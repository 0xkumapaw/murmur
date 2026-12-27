// Bridges a wallet's own ETH from another chain to the same address on Ink, through Relay (relay.link).
// Relay's quote is untrusted input: everything it asks a wallet to sign is checked against what was requested.
import {
  createPublicClient, createWalletClient, decodeFunctionData, defineChain, getAddress, parseAbi, parseEther,
  type Address, type Hex,
} from "viem";
import { CHAINS, ZERO } from "./config.js";
import { mapLimit } from "./chain.js";
import { pacedHttp } from "./rpc.js";
import { getAccount } from "./vault.js";

// Relay retires /quote/v2 on 2027-02-23. Its replacement, /quote/v3, needs an API key and has a different response shape.
const RELAY_API = "https://api.relay.link";
/** Relay's deposit contract, same address on both source chains. Quotes that pay anything else are refused. */
const RELAY_DEPOSITORY: Address = "0x4cD00E387622C35bDDB9b4c962C136462338BC31";
const depositoryAbi = parseAbi(["function depositNative(address depositor, bytes32 id) payable"]);
const MAX_LOSS_BPS = 500n; // refuse quotes that lose more than 5% (tiny amounts, or no liquidity)
const MIN_GAS_RESERVE = parseEther("0.00001");

const source = (id: number, name: string, rpc: string, explorer: string) => {
  const chain = defineChain({ id, name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  return { chain, rpc, explorer, pub: createPublicClient({ chain, transport: pacedHttp(rpc) }) };
};
export const SOURCES = {
  base: source(8453, "Base", process.env.BASE_RPC_URL || "https://mainnet.base.org", "https://basescan.org"),
  robinhood: source(4663, "Robinhood Chain", process.env.ROBINHOOD_RPC_URL || "https://robinhood.drpc.org", "https://robin.etherscan.io"),
};
type Source = (typeof SOURCES)[keyof typeof SOURCES];

export function getSource(key: unknown): Source {
  if (typeof key !== "string" || !Object.hasOwn(SOURCES, key)) throw new Error("Unknown source chain");
  return SOURCES[key as keyof typeof SOURCES];
}

async function relay(path: string, body?: unknown, retries = 6): Promise<any> {
  const res = await fetch(RELAY_API + path, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 429 && retries > 0) { // quotes without an API key are throttled; nothing is signed yet, so waiting is safe
    await new Promise((r) => setTimeout(r, 10_000));
    return relay(path, body, retries - 1);
  }
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Relay: ${data.message || `request failed (${res.status})`}`);
  return data;
}

/** Get a quote for `amount` ETH to the same address on Ink and return the deposit only if it does exactly that. */
export async function quoteBridge(src: Source, wallet: Address, amount: bigint) {
  const q = await relay("/quote/v2", {
    user: wallet, recipient: wallet, refundTo: wallet, tradeType: "EXACT_INPUT", amount: amount.toString(),
    slippageTolerance: "100", // 1%; Relay refunds the wallet instead of delivering less
    originChainId: src.chain.id, originCurrency: ZERO,
    destinationChainId: CHAINS.ink.chain.id, destinationCurrency: ZERO,
  });
  const refuse = (why: string): never => { throw new Error(`Refused Relay quote: ${why}`); };
  const step = q.steps?.[0];
  const tx = step?.items?.[0]?.data;
  if (q.steps?.length !== 1 || step.kind !== "transaction" || step.items.length !== 1 || !tx) refuse("unexpected steps");
  if (tx.chainId !== src.chain.id || BigInt(tx.value) !== amount) refuse("wrong chain or amount");
  if (getAddress(tx.to) !== RELAY_DEPOSITORY) refuse("unknown deposit contract");
  const { args: [depositor, id] } = decodeFunctionData({ abi: depositoryAbi, data: tx.data });
  if (depositor !== wallet || id !== q.protocol?.v2?.orderId) refuse("deposit is for someone else");
  const out = q.details?.currencyOut;
  if (getAddress(q.details?.recipient) !== wallet || out?.currency?.chainId !== CHAINS.ink.chain.id || out.currency.address !== ZERO)
    refuse("wrong recipient or output");
  const received = BigInt(out.minimumAmount ?? out.amount);
  if (received * 10_000n < amount * (10_000n - MAX_LOSS_BPS)) refuse("fees above 5% - bridge a larger amount");
  return { to: RELAY_DEPOSITORY, data: tx.data as Hex, value: amount, requestId: step.requestId as Hex, received };
}

/** Current fees, and the ETH a wallet has to keep back to pay for its deposit. */
async function depositGas(src: Source) {
  const fees = await src.pub.estimateFeesPerGas();
  const gasCost = 100_000n * fees.maxFeePerGas; // a deposit uses about a third of this
  return { fees, reserve: gasCost > MIN_GAS_RESERVE ? gasCost : MIN_GAS_RESERVE };
}

/** Each wallet's ETH on the source chain, and how much of it can be bridged once gas is kept back. */
export async function sourceBalances(src: Source, wallets: Address[]) {
  const { reserve } = await depositGas(src);
  return mapLimit(wallets, 5, async (address) => {
    const native = await src.pub.getBalance({ address });
    return { address, native: native.toString(), max: (native > reserve ? native - reserve : 0n).toString() };
  });
}

/** Relay normally fills within seconds. "pending" only means it hasn't confirmed yet, not that it failed. */
async function waitForFill(requestId: Hex): Promise<"success" | "refund" | "failure" | "pending"> {
  for (let i = 0; i < 30; i++) {
    const s = await relay(`/intents/status/v3?requestId=${requestId}`).catch(() => null); // keep polling through API hiccups
    if (s && ["success", "refund", "failure"].includes(s.status)) return s.status;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return "pending";
}

/** Bridge from one wallet to itself on Ink. `amount` in ETH, or null for the whole balance minus gas. */
export async function bridgeToInk(src: Source, wallet: Address, amount: string | null) {
  const account = getAccount(wallet);
  const [balance, { fees, reserve }] = await Promise.all([src.pub.getBalance({ address: wallet }), depositGas(src)]);
  const value = amount === null ? balance - reserve : parseEther(amount);
  if (value <= 0n || value + reserve > balance) throw new Error(`Not enough ETH on ${src.chain.name}`);

  const { requestId, received, ...tx } = await quoteBridge(src, wallet, value);
  const gas = await src.pub.estimateGas({ account: wallet, ...tx }); // surfaces reverts before anything is spent
  const hash = await createWalletClient({ account, chain: src.chain, transport: pacedHttp(src.rpc) })
    .sendTransaction({ ...tx, gas: (gas * 13n) / 10n, ...fees });
  // From here on the deposit may be on-chain, so always return the hash instead of an error that invites a retry.
  const result = { hash, amountIn: value.toString(), received: received.toString() };
  const receipt = await src.pub.waitForTransactionReceipt({ hash, timeout: 60_000 }).catch(() => null);
  if (!receipt) return { ...result, status: "pending" as const };
  if (receipt.status !== "success") return { ...result, status: "reverted" as const };
  return { ...result, status: await waitForFill(requestId) };
}
