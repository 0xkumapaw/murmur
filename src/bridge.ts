// Bridges a wallet's own native coin between chains through LI.FI (li.fi), which picks the best bridge per transfer.
// LI.FI's quote is untrusted input: everything it asks a wallet to sign is checked against what was requested.
import {
  createPublicClient, createWalletClient, decodeAbiParameters, defineChain, getAddress, parseAbiParameters, parseEther,
  parseGwei, type Address, type Hex,
} from "viem";
import { getBase58Encoder } from "@solana/kit";
import { CHAINS, ZERO, l1FeeOracleAbi } from "./config.js";
import { getCtx, mapLimit } from "./chain.js";
import { pacedHttp } from "./rpc.js";
import { SOLANA, SYSTEM, solAddress } from "./solana.js";
import { getAccount, getSolanaSecret } from "./vault.js";

const LIFI_API = "https://li.quest/v1";
const LIFI_KEY = process.env.LIFI_API_KEY; // without a key LI.FI allows 75 quotes per two hours
/** Relay was exploited and paused on 2027-01-01. LI.FI may offer it again once it reopens; leave it out until that is settled. */
const DENIED_BRIDGES = ["relay", "relaydepository"];
const MAX_LOSS = 0.05; // refuse quotes that lose more than 5% (tiny amounts, or no liquidity)
const GAS_UNITS = 1_300_000n; // the most expensive route (Base to Solana) is given a limit of 1M
const MIN_GAS_RESERVE = parseEther("0.00001");
const FILL_TIMEOUT = 120_000;
/** What LI.FI's contract records as the receiver when the real one is not an EVM address. */
const NON_EVM_RECEIVER: Address = "0x11f111f111f111F111f111f111F111f111f111F1";
const L1_FEE_ORACLE: Address = "0x420000000000000000000000000000000000000F"; // same on every OP Stack chain

/** First argument of every LI.FI bridge call, whichever bridge it uses. */
const bridgeDataParams = parseAbiParameters([
  "BridgeData data",
  "struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }",
]);

// ---------- chains ----------

const source = (id: number, name: string, rpcUrl: string, explorer: string, diamond: Address, opStack: boolean) => {
  const chain = defineChain({ id, name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  const pub = createPublicClient({ chain, transport: pacedHttp(rpcUrl) });
  return { chain, explorer, diamond, opStack, minTip: 0n, net: () => ({ pub, rpcUrl }) };
};
/** Chains a wallet can bridge from; all of them use ETH. `diamond` is LI.FI's contract there: quotes that pay anything else are refused. */
const SOURCES = {
  ink: {
    chain: CHAINS.ink.chain, explorer: CHAINS.ink.explorer, diamond: "0x864b314D4C5a0399368609581d3E8933a63b9232" as Address, opStack: true,
    minTip: parseGwei(String(CHAINS.ink.minTipGwei)),
    net: () => { const { pub, rpcUrl } = getCtx("ink"); return { pub, rpcUrl }; }, // follows the RPC setting
  },
  base: source(8453, "Base", process.env.BASE_RPC_URL || "https://mainnet.base.org", "https://basescan.org", "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE", true),
  robinhood: source(4663, "Robinhood Chain", process.env.ROBINHOOD_RPC_URL || "https://robinhood.drpc.org", "https://robin.etherscan.io", "0xB477751B76CF82d00a686A1232f5fCD772414Af3", false),
};
type SourceKey = keyof typeof SOURCES;
type Source = (typeof SOURCES)[SourceKey];

const DESTS = {
  ink: { id: 57073, name: "Ink", symbol: "ETH", decimals: 18 },
  robinhood: { id: 4663, name: "Robinhood Chain", symbol: "ETH", decimals: 18 },
  solana: { id: 1151111081099710, name: "Solana", symbol: "SOL", decimals: SOLANA.decimals }, // LI.FI's own id for Solana
  bnb: { id: 56, name: "BNB Chain", symbol: "BNB", decimals: 18 },
  base: { id: 8453, name: "Base", symbol: "ETH", decimals: 18 },
  arbitrum: { id: 42161, name: "Arbitrum", symbol: "ETH", decimals: 18 },
  optimism: { id: 10, name: "Optimism", symbol: "ETH", decimals: 18 },
  ethereum: { id: 1, name: "Ethereum", symbol: "ETH", decimals: 18 },
};
type DestKey = keyof typeof DESTS;

/** `via`: nothing bridges Ink to Solana directly, so the dashboard runs two transfers with the same wallet in between. */
const ROUTES: { from: SourceKey; to: DestKey; via?: SourceKey }[] = [
  { from: "ink", to: "robinhood" },
  { from: "ink", to: "solana", via: "base" },
  { from: "ink", to: "bnb" },
  { from: "ink", to: "base" },
  { from: "ink", to: "arbitrum" },
  { from: "ink", to: "optimism" },
  { from: "ink", to: "ethereum" },
  { from: "base", to: "ink" },
  { from: "base", to: "solana" }, // also finishes an Ink to Solana transfer that stopped halfway
  { from: "robinhood", to: "ink" },
];

/** What the dashboard needs to offer the bridge. */
export const bridgeInfo = {
  sources: Object.entries(SOURCES).map(([key, s]) => ({ key, name: s.chain.name, explorer: s.explorer })),
  dests: Object.entries(DESTS).map(([key, { name, symbol, decimals }]) => ({ key, name, symbol, decimals })),
  routes: ROUTES,
};

export function getSource(key: unknown): Source {
  if (typeof key !== "string" || !Object.hasOwn(SOURCES, key)) throw new Error("Unknown source chain");
  return SOURCES[key as SourceKey];
}

/** One transfer a wallet can make in a single transaction. */
export function getLeg(from: unknown, to: unknown) {
  const route = ROUTES.find((r) => r.from === from && r.to === to && !r.via);
  if (!route) throw new Error("That bridge route is not supported");
  return { src: SOURCES[route.from], dest: { key: route.to, ...DESTS[route.to] } };
}
type Leg = ReturnType<typeof getLeg>;

// ---------- LI.FI ----------

async function lifi(path: string, params: Record<string, string>): Promise<any> {
  const res = await fetch(`${LIFI_API}${path}?${new URLSearchParams(params)}`, {
    headers: LIFI_KEY ? { "x-lifi-api-key": LIFI_KEY } : {}, signal: AbortSignal.timeout(45_000),
  }).catch(() => { throw new Error("LI.FI could not be reached"); });
  const data: any = await res.json().catch(() => null);
  if (res.status === 429) {
    const minutes = Math.ceil(Number(res.headers.get("ratelimit-reset")) / 60);
    throw new Error(`LI.FI's request limit is used up${minutes > 0 ? `, try again in about ${minutes} min` : ""}${LIFI_KEY ? "" : " or set LIFI_API_KEY"}`);
  }
  if (!res.ok || !data) throw new Error(`LI.FI: ${data?.message ?? `request failed (${res.status})`}`);
  return data;
}

/** Quote `amount` of native coin to `recipient` and return the transaction only if it does exactly that. */
export async function quoteBridge({ src, dest }: Leg, wallet: Address, recipient: string, amount: bigint) {
  const toSolana = dest.key === "solana";
  const toToken: string = toSolana ? SYSTEM : ZERO;
  const q = await lifi("/quote", {
    fromChain: String(src.chain.id), toChain: String(dest.id), fromToken: ZERO, toToken, fromAmount: String(amount),
    fromAddress: wallet, toAddress: recipient, slippage: "0.01",
    allowDestinationCall: "false", // the bridge must pay the recipient itself, not a contract that is meant to forward it
    denyBridges: DENIED_BRIDGES.join(","),
  });
  const refuse = (why: string): never => { throw new Error(`Refused LI.FI quote: ${why}`); };
  const tx = q.transactionRequest;
  if (!tx || !/^0x[0-9a-f]{8,}$/i.test(tx.data ?? "")) refuse("no transaction");
  if (tx.chainId !== src.chain.id || BigInt(tx.value) !== amount) refuse("wrong chain or amount");
  if (getAddress(tx.to) !== src.diamond) refuse("unknown contract");
  const data = tx.data as Hex;
  const [b] = decodeAbiParameters(bridgeDataParams, `0x${data.slice(10)}`);
  if (b.destinationChainId !== BigInt(dest.id)) refuse("wrong destination chain");
  if (b.hasDestinationCall || DENIED_BRIDGES.includes(b.bridge.toLowerCase())) refuse("unwanted bridge");
  if (b.receiver !== (toSolana ? NON_EVM_RECEIVER : recipient)) refuse("wrong recipient");
  if (toSolana) { // the contract's common part can't hold a Solana address; it has to be in the part for the bridge used
    const key = Buffer.from(getBase58Encoder().encode(recipient)).toString("hex");
    if (!data.toLowerCase().includes(key)) refuse("wrong recipient");
  }
  const out = q.action?.toToken;
  if (out?.chainId !== dest.id || out.address !== toToken || out.decimals !== dest.decimals) refuse("wrong output coin");
  const received = BigInt(q.estimate.toAmountMin);
  // ETH to ETH compares amounts; other coins can only be compared through LI.FI's own prices.
  const rate = dest.symbol === "ETH" ? 1 : Number(out.priceUSD) / Number(q.action.fromToken.priceUSD);
  const kept = (Number(received) / 10 ** dest.decimals) * rate / (Number(amount) / 1e18);
  if (!(kept >= 1 - MAX_LOSS)) refuse("fees above 5% - bridge a larger amount"); // also catches a missing price (NaN)
  return { to: src.diamond, data, value: amount, received, bridge: String(q.toolDetails?.name ?? q.tool) };
}

// ---------- balances and gas ----------

/** Current fees, and the ETH a wallet has to keep back to pay for its bridge transaction. */
async function bridgeGas(src: Source) {
  const { pub } = src.net();
  const [est, l1] = await Promise.all([
    pub.estimateFeesPerGas(),
    // OP Stack chains charge for the data on top of gas; the largest call is about 2000 bytes. Doubled: the price can rise.
    src.opStack ? pub.readContract({ address: L1_FEE_ORACLE, abi: l1FeeOracleAbi, functionName: "getL1FeeUpperBound", args: [2200n] }).then((v) => v * 2n) : 0n,
  ]);
  const tip = est.maxPriorityFeePerGas > src.minTip ? est.maxPriorityFeePerGas : src.minTip;
  const fees = { maxPriorityFeePerGas: tip, maxFeePerGas: est.maxFeePerGas + tip - est.maxPriorityFeePerGas };
  const cost = GAS_UNITS * fees.maxFeePerGas + l1;
  return { fees, l1, reserve: cost > MIN_GAS_RESERVE ? cost : MIN_GAS_RESERVE };
}

/** Each wallet's ETH on the source chain, and how much of it can be bridged once gas is kept back. */
export async function sourceBalances(src: Source, wallets: Address[]) {
  const { reserve } = await bridgeGas(src);
  return mapLimit(wallets, 5, async (address) => {
    const native = await src.net().pub.getBalance({ address });
    return { address, native: native.toString(), max: (native > reserve ? native - reserve : 0n).toString() };
  });
}

// ---------- bridging ----------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Fill = { status: "success" | "partial" | "refund" | "failure" | "pending"; arrived: string | null };
/** Most transfers land within seconds. "pending" only means it hasn't confirmed yet, not that it failed. */
async function waitForFill(src: Source, dest: Leg["dest"], hash: Hex): Promise<Fill> {
  const end = Date.now() + FILL_TIMEOUT;
  for (let wait = 4000; Date.now() < end; wait = Math.min(wait + 1000, 10_000)) {
    await sleep(wait);
    const s = await lifi("/status", { txHash: hash, fromChain: String(src.chain.id) }).catch(() => null); // keep polling through API hiccups
    if (s?.sending?.txHash?.toLowerCase() !== hash) continue; // LI.FI also matches other ids, so make sure it is this transfer
    if (s.substatus === "REFUNDED") return { status: "refund", arrived: null };
    if (s.status === "FAILED") return { status: "failure", arrived: null };
    if (s.status !== "DONE") continue;
    const r = s.receiving;
    const full = s.substatus === "COMPLETED" && r?.chainId === dest.id && r.token?.address === (dest.key === "solana" ? SYSTEM : ZERO);
    return full ? { status: "success", arrived: String(r.amount) } : { status: "partial", arrived: null };
  }
  return { status: "pending", arrived: null };
}

/**
 * Bridge from one wallet. EVM chains always pay the same address; Solana pays `recipient`, which must be a vault wallet.
 * `amount` in ETH, or null for the whole balance minus gas. With `upTo` the amount is a ceiling: gas comes out of it
 * when the wallet holds nothing else, as it does halfway to Solana.
 */
export async function bridge(leg: Leg, p: { wallet: Address; recipient: string | null; amount: string | null; upTo: boolean }) {
  const { src, dest } = leg;
  const { wallet } = p;
  const account = getAccount(wallet);
  let recipient: string = wallet;
  if (dest.key === "solana") {
    recipient = solAddress(p.recipient ?? "", "Solana recipient");
    getSolanaSecret(recipient); // throws unless the vault holds its key
  }
  const wanted = p.amount === null ? null : parseEther(p.amount);
  const { pub, rpcUrl } = src.net();
  const { fees, l1, reserve } = await bridgeGas(src);
  let balance = await pub.getBalance({ address: wallet });
  for (let i = 0; p.upTo && wanted !== null && balance < wanted && i < 8; i++) { // funds that just arrived may not show on this RPC yet
    await sleep(2000);
    balance = await pub.getBalance({ address: wallet });
  }
  const max = balance - reserve;
  const value = wanted === null || (p.upTo && wanted > max) ? max : wanted;
  if (value <= 0n || value > max) throw new Error(`Not enough ETH on ${src.chain.name}`);

  const { received, bridge: via, ...tx } = await quoteBridge(leg, wallet, recipient, value);
  const gas = ((await pub.estimateGas({ account: wallet, ...tx })) * 13n) / 10n; // surfaces reverts before anything is spent
  if (value + gas * fees.maxFeePerGas + l1 > balance) throw new Error(`Not enough ETH on ${src.chain.name} for gas`);
  const hash = await createWalletClient({ account, chain: src.chain, transport: pacedHttp(rpcUrl) }).sendTransaction({ ...tx, gas, ...fees });
  // From here on the transfer may be on-chain, so always return the hash instead of an error that invites a retry.
  const result = { hash, bridge: via, amountIn: value.toString(), received: received.toString(), arrived: null };
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 }).catch(() => null);
  if (!receipt) return { ...result, status: "pending" as const };
  if (receipt.status !== "success") return { ...result, status: "reverted" as const };
  return { ...result, ...(await waitForFill(src, dest, hash)) };
}
