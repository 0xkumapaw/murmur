// Solana, write side: multi-wallet buy / sell through Jupiter, SOL distribution and sweep.
import {
  AccountRole, address, appendTransactionMessageInstructions, blockhash, compileTransaction,
  compressTransactionMessageUsingAddressLookupTables, createKeyPairFromBytes, createTransactionMessage, getBase58Encoder,
  getBase64EncodedWireTransaction, getSignatureFromTransaction, pipe, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, signTransaction, type Address, type Instruction,
} from "@solana/kit";
import { parseUnits } from "viem";
import { mapLimit, type Side } from "./chain.js";
import {
  ATA_PROGRAM, JUPITER_ROUTE, SOLANA, SYSTEM, TOKEN, WSOL, ataOf, getAccounts, jupiterBuild, lookupTables, rpc, solAddress,
  solanaBalances, tokenProgramOf,
} from "./solana.js";
import { getSolanaSecret } from "./vault.js";

const CONCURRENCY = 4;
const COMPUTE_BUDGET = address("ComputeBudget111111111111111111111111111111");
const JUPITER = address("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
const MAX_COMPUTE = 1_400_000;
const TRANSFER_COMPUTE = 1_000; // a transfer plus the two compute budget instructions uses 450
const SIGNATURE_FEE = 5_000n;
const RENT_MINIMUM = 890_880n; // an account can't be left with less than this, except nothing at all
const MAX_OVERHEAD = parseUnits("0.02", 9); // token account deposits; real swaps need well under half of this
const BUY_RESERVE = parseUnits("0.01", 9); // kept back for deposits and fees when buying with "% of balance"
const TRANSFERS_PER_TX = 18; // what fits in one transaction

export type SolResult = {
  address: string; ok: boolean; hash?: string; error?: string; amountIn?: string; expectedOut?: string; minOut?: string;
};
type Table = Record<Address, Address[]>;

const errMsg = (e: unknown) => ((e as any)?.message || String(e)).slice(0, 300);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------- transactions ----------

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };

/** The priority fee is entered as SOL per transaction; the network wants micro-lamports per compute unit. */
export function budget(limit: number, priorityFee: bigint): Instruction[] {
  return [
    { programAddress: COMPUTE_BUDGET, accounts: [], data: Buffer.concat([Buffer.from([2]), u32(limit)]) },
    { programAddress: COMPUTE_BUDGET, accounts: [], data: Buffer.concat([Buffer.from([3]), u64((priorityFee * 1_000_000n) / BigInt(limit))]) },
  ];
}
export const transferIx = (from: Address, to: Address, lamports: bigint): Instruction => ({
  programAddress: SYSTEM,
  accounts: [{ address: from, role: AccountRole.WRITABLE_SIGNER }, { address: to, role: AccountRole.WRITABLE }],
  data: Buffer.concat([u32(2), u64(lamports)]),
});

type Recent = { blockhash: string; lastValidBlockHeight: number };
const recentBlockhash = async (): Promise<Recent> => (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value;

export function compile(payer: Address, instructions: Instruction[], recent: Recent, tables: Table = {}) {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash(recent.blockhash), lastValidBlockHeight: BigInt(recent.lastValidBlockHeight) }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => compressTransactionMessageUsingAddressLookupTables(m, tables),
  );
  return compileTransaction(message);
}

function describeFailure(err: any, logs: string[] = []): string {
  const text = JSON.stringify(err);
  const custom = err?.InstructionError?.[1]?.Custom;
  if (custom === 6001) return "Price moved past the slippage limit, nothing was sent";
  if (/AccountNotFound|InsufficientFunds/.test(text) || logs.some((l) => /insufficient (lamports|funds)/i.test(l))) return "Not enough SOL for the amount plus fees and token account deposits";
  const reason = [...logs].reverse().find((l) => /Error Message: |Error: /.test(l))?.replace(/^.*?(Error Message: |Error: )/, "");
  return `Simulation failed, nothing was sent: ${reason ?? text}`;
}

/** Dry-run against current state. Surfaces failures before anything is sent, and shows the wallet's SOL balance afterwards. */
export async function simulate(payer: Address, instructions: Instruction[], recent: Recent, tables?: Table) {
  const wire = getBase64EncodedWireTransaction(compile(payer, instructions, recent, tables) as any);
  const { value } = await rpc("simulateTransaction", [wire, {
    encoding: "base64", sigVerify: false, commitment: "confirmed", accounts: { encoding: "base64", addresses: [payer] },
  }]);
  if (value.err) throw new Error(describeFailure(value.err, value.logs ?? []));
  return { units: Number(value.unitsConsumed), after: BigInt(value.accounts?.[0]?.lamports ?? 0) };
}

const withHash = (message: string, hash: string) => Object.assign(new Error(message), { hash });

/**
 * Sign locally, send, and resend until it lands or its blockhash expires. The signature is known up front, so errors
 * can say whether a retry is safe.
 */
async function send(payer: Address, instructions: Instruction[], recent: Recent, tables?: Table): Promise<string> {
  const keys = await createKeyPairFromBytes(getBase58Encoder().encode(getSolanaSecret(payer)));
  const signed = await signTransaction([keys], compile(payer, instructions, recent, tables));
  const hash = getSignatureFromTransaction(signed);
  const wire = getBase64EncodedWireTransaction(signed);
  const push = () => rpc("sendTransaction", [wire, { encoding: "base64", skipPreflight: true, maxRetries: 0 }]);
  const status = async () => (await rpc("getSignatureStatuses", [[hash]])).value[0];
  let refused = "";
  await push().catch((e) => { refused = ` (${errMsg(e)})`; }); // it may still have got through, so watch for it either way

  const started = Date.now();
  for (let round = 1; Date.now() - started < 120_000; round++) {
    await sleep(2000);
    try {
      // Height first: if the blockhash had already expired then, a missing status afterwards is final.
      const expired = round % 5 === 0 && (await rpc<number>("getBlockHeight", [{ commitment: "confirmed" }])) > recent.lastValidBlockHeight + 20;
      const s = await status();
      if (s?.err) throw withHash(`Transaction failed on-chain: ${s.err?.InstructionError?.[1]?.Custom === 6001 ? "price moved past the slippage limit" : JSON.stringify(s.err)}`, hash);
      if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return hash;
      if (expired && !s) throw withHash(`Expired without landing, so nothing was spent${refused}. Try a higher priority fee`, hash);
      if (!s && round % 2 === 0) await push();
    } catch (e) {
      if ((e as any)?.hash) throw e; // anything else is an RPC hiccup: keep watching
    }
  }
  throw withHash(`Sent, but not confirmed yet${refused}. Check the link before retrying`, hash);
}

// ---------- checking what Jupiter wants signed ----------

type RawInstruction = { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string };
export type Expected = {
  wallet: Address; side: Side; mint: Address; amountIn: bigint; slippageBps: bigint; solAta: Address; tokenAta: Address;
};

/** The swap instruction layouts in use: where the arguments start, and which account is which. */
const LAYOUTS: Record<string, { args: number; authority: number; source: number; destination: number; mintIn: number; mintOut: number; otherDestination?: number }> = {
  bb64facc31c4af14: { args: 8, authority: 0, source: 1, destination: 2, mintIn: 3, mintOut: 4, otherDestination: 7 }, // route_v2
  d19853937cfed8e9: { args: 9, authority: 1, source: 2, destination: 5, mintIn: 6, mintOut: 7 }, // shared_accounts_route_v2
};

/** Accept Jupiter's instructions only if they do exactly the requested swap, from and to this wallet's own accounts. */
export function checkBuild(build: any, x: Expected): { instructions: Instruction[]; expectedOut: bigint } {
  const refuse = (why: string): never => { throw new Error(`Refused Jupiter transaction: ${why}`); };
  const setup: RawInstruction[] = build.setupInstructions ?? [];
  const swap: RawInstruction = build.swapInstruction ?? refuse("no swap");
  const cleanup: RawInstruction | null = build.cleanupInstruction ?? null;
  if (build.otherInstructions?.length || build.tipInstruction) refuse("unexpected extra instructions");
  const all = [...setup, swap, ...(cleanup ? [cleanup] : [])];
  if (all.some((i) => i.accounts.some((a) => a.isSigner && a.pubkey !== x.wallet))) refuse("needs another signer");

  let wrapped = false;
  for (const i of setup) {
    const data = Buffer.from(i.data, "base64");
    const at = (n: number) => i.accounts[n]?.pubkey;
    if (i.programId === ATA_PROGRAM && data.length <= 1 && (data[0] ?? 0) <= 1) {
      if (at(0) !== x.wallet || at(2) !== x.wallet) refuse("creates an account for someone else");
    } else if (i.programId === SYSTEM && data.length === 12 && data.readUInt32LE(0) === 2) {
      if (x.side !== "buy" || wrapped || at(0) !== x.wallet || at(1) !== x.solAta || data.readBigUInt64LE(4) !== x.amountIn) refuse("unexpected SOL transfer");
      wrapped = true;
    } else if (!(i.programId === TOKEN && data.length === 1 && data[0] === 17 && at(0) === x.solAta)) { // SyncNative
      refuse("unexpected setup instruction");
    }
  }

  const data = Buffer.from(swap.data, "base64");
  const layout = LAYOUTS[data.subarray(0, 8).toString("hex")];
  if (swap.programId !== JUPITER || !layout) refuse("unknown swap instruction");
  const at = (n: number) => swap.accounts[n]?.pubkey;
  const [source, destination, mintIn, mintOut] = x.side === "buy" ? [x.solAta, x.tokenAta, WSOL, x.mint] : [x.tokenAta, x.solAta, x.mint, WSOL];
  if (at(layout.authority) !== x.wallet || at(layout.source) !== source || at(layout.destination) !== destination) refuse("swap uses other accounts");
  if (at(layout.mintIn) !== mintIn || at(layout.mintOut) !== mintOut) refuse("swap is for another token");
  if (layout.otherDestination !== undefined && at(layout.otherDestination) !== JUPITER) refuse("swap pays someone else"); // the program id means "not set"
  const { args } = layout;
  if (data.readBigUInt64LE(args) !== x.amountIn) refuse("wrong amount");
  const expectedOut = data.readBigUInt64LE(args + 8); // the program enforces this minus slippage
  if (expectedOut <= 0n || expectedOut !== BigInt(build.outAmount)) refuse("quote does not match");
  if (BigInt(data.readUInt16LE(args + 16)) > x.slippageBps) refuse("slippage above your limit");
  if (data.readUInt16LE(args + 18) !== 0 || data.readUInt16LE(args + 20) !== 0) refuse("extra fees");

  if (cleanup) { // CloseAccount: unwraps the SOL back to the wallet
    const c = (n: number) => cleanup.accounts[n]?.pubkey;
    if (cleanup.programId !== TOKEN || cleanup.data !== "CQ==" || c(0) !== x.solAta || c(1) !== x.wallet || c(2) !== x.wallet) refuse("unexpected cleanup instruction");
  } else if (x.side === "sell") refuse("does not unwrap the SOL");

  const role = (a: { isSigner: boolean; isWritable: boolean }) =>
    a.isSigner ? (a.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
  return {
    expectedOut,
    instructions: all.map((i) => ({
      programAddress: address(i.programId),
      accounts: i.accounts.map((a) => ({ address: address(a.pubkey), role: role(a) })),
      data: Buffer.from(i.data, "base64"),
    })),
  };
}

/** Quote, check and dry-run one swap, ready to be signed. */
export async function prepareSwap(wallet: Address, side: Side, mint: Address, amountIn: bigint, slippageBps: bigint, priorityFee: bigint, balance: bigint) {
  const [solAta, tokenAta] = await Promise.all([ataOf(wallet, WSOL, TOKEN), tokenProgramOf(mint).then((p) => ataOf(wallet, mint, p))]);
  const [input, output] = side === "buy" ? [WSOL, mint] : [mint, WSOL];
  const build = await jupiterBuild(wallet, input, output, amountIn, slippageBps);
  const { instructions, expectedOut } = checkBuild(build, { wallet, side, mint, amountIn, slippageBps, solAta, tokenAta });
  const minOut = (expectedOut * (10_000n - slippageBps)) / 10_000n;
  const [tables, recent] = await Promise.all([lookupTables(build.addressesByLookupTableAddress ?? {}), recentBlockhash()]);
  const { units, after } = await simulate(wallet, [...budget(MAX_COMPUTE, priorityFee), ...instructions], recent, tables);
  const floor = balance - MAX_OVERHEAD - priorityFee + (side === "buy" ? -amountIn : minOut);
  if (after < floor) throw new Error("Refused Jupiter transaction: it would take more SOL than the trade needs");
  const limit = Math.min(MAX_COMPUTE, Math.ceil(units * 1.2) + 5_000);
  return { instructions: [...budget(limit, priorityFee), ...instructions], recent, tables, expectedOut, minOut };
}

// ---------- batch operations ----------

export type SolTradeParams = { token: string; routeId: string; wallets: string[]; slippagePct: number; priorityFee: number };

function checkTrade(p: SolTradeParams) {
  if (p.routeId !== JUPITER_ROUTE) throw new Error("Unknown route - reload the token");
  if (!(p.slippagePct > 0) || p.slippagePct > 100) throw new Error("Slippage must be between 0 and 100%");
  return { mint: solAddress(p.token, "token"), wallets: unique(p.wallets), bps: BigInt(Math.round(p.slippagePct * 100)), fee: priorityLamports(p.priorityFee) };
}
function unique(list: string[]): Address[] {
  const out = [...new Set(list.map((a) => solAddress(a, "wallet")))];
  if (!out.length) throw new Error("Select at least one wallet");
  return out;
}
function priorityLamports(sol: number): bigint {
  if (!(sol >= 0) || sol > 0.1) throw new Error("Priority fee must be 0-0.1 SOL per transaction");
  return BigInt(Math.round(sol * 1e9));
}

/**
 * One swap per wallet, a few at a time. Each wallet is quoted right before its own swap, so the quote already includes
 * the price impact of the wallets that went before it. Failures are reported per wallet, never thrown.
 */
function runSwaps(side: Side, mint: Address, balances: { address: Address; native: bigint }[], amounts: bigint[], bps: bigint, fee: bigint): Promise<SolResult[]> {
  return mapLimit(balances, CONCURRENCY, async ({ address: wallet, native }, i): Promise<SolResult> => {
    const amountIn = amounts[i];
    let base: Omit<SolResult, "ok"> = { address: wallet, amountIn: amountIn.toString() };
    if (amountIn <= 0n) return { ...base, ok: false, error: "Nothing to trade (balance too low)" };
    if (side === "buy" && amountIn >= native) return { ...base, ok: false, error: `Not enough ${SOLANA.symbol}` };
    try {
      const swap = await prepareSwap(wallet, side, mint, amountIn, bps, fee, native);
      base = { ...base, expectedOut: swap.expectedOut.toString(), minOut: swap.minOut.toString() };
      return { ...base, ok: true, hash: await send(wallet, swap.instructions, swap.recent, swap.tables) };
    } catch (e) {
      return { ...base, ok: false, error: errMsg(e), hash: (e as any)?.hash };
    }
  });
}

export async function solanaBuy(p: SolTradeParams & { mode: "fixed" | "percent"; amount: string }): Promise<SolResult[]> {
  const { mint, wallets, bps, fee } = checkTrade(p);
  const balances = await solanaBalances(wallets);
  let amounts: bigint[];
  if (p.mode === "percent") {
    const pct = Number(p.amount);
    if (!(pct > 0) || pct > 100) throw new Error("Percent must be between 0 and 100");
    const reserve = BUY_RESERVE + fee;
    amounts = balances.map((b) => (b.native > reserve ? ((b.native - reserve) * BigInt(Math.round(pct * 100))) / 10_000n : 0n));
  } else {
    const each = parseUnits(p.amount, SOLANA.decimals);
    if (each <= 0n) throw new Error("Amount must be greater than 0");
    amounts = wallets.map(() => each);
  }
  return runSwaps("buy", mint, balances, amounts, bps, fee);
}

export async function solanaSell(p: SolTradeParams & { percent: number }): Promise<SolResult[]> {
  const { mint, wallets, bps, fee } = checkTrade(p);
  if (!(p.percent > 0) || p.percent > 100) throw new Error("Percent must be between 0 and 100");
  const balances = await solanaBalances(wallets, mint);
  const amounts = balances.map((b) => (p.percent === 100 ? b.token : (b.token * BigInt(Math.round(p.percent * 100))) / 10_000n));
  if (amounts.every((a) => a === 0n)) throw new Error("None of the selected wallets hold this token");
  return runSwaps("sell", mint, balances, amounts, bps, fee);
}

/** Fund many wallets from one. Each transaction holds up to 18 transfers and either pays all of them or none. */
export async function solanaDistribute(p: { from: string; wallets: string[]; amountEach: string; priorityFee: number }) {
  const from = solAddress(p.from, "funding wallet");
  const recipients = unique(p.wallets).filter((w) => w !== from);
  if (!recipients.length) throw new Error("Select at least one wallet other than the funding wallet");
  const each = parseUnits(p.amountEach, SOLANA.decimals);
  if (each <= 0n) throw new Error("Amount must be greater than 0");
  const fee = priorityLamports(p.priorityFee);
  const [funder, ...targets] = await solanaBalances([from, ...recipients]);
  if (targets.some((t) => t.native + each < RENT_MINIMUM)) throw new Error("Solana requires at least 0.00089088 SOL in a wallet - send more to each");
  const count = Math.ceil(recipients.length / TRANSFERS_PER_TX);
  if (funder.native < each * BigInt(recipients.length) + (SIGNATURE_FEE + fee) * BigInt(count)) throw new Error("The funding wallet does not hold enough SOL");

  const batches: { ok: boolean; recipients: number; total: string; hash?: string; error?: string }[] = [];
  for (let n = 0; n < count; n++) {
    const group = recipients.slice(n * TRANSFERS_PER_TX, (n + 1) * TRANSFERS_PER_TX);
    const base = { recipients: group.length, total: (each * BigInt(group.length)).toString() };
    if (batches.some((b) => !b.ok)) { // don't keep paying out once something went wrong
      batches.push({ ...base, ok: false, error: "Not sent, because an earlier batch failed" });
      continue;
    }
    try {
      const instructions = [...budget(TRANSFER_COMPUTE + 200 * group.length, fee), ...group.map((to) => transferIx(from, to, each))];
      const recent = await recentBlockhash();
      await simulate(from, instructions, recent);
      batches.push({ ...base, ok: true, hash: await send(from, instructions, recent) });
    } catch (e) {
      batches.push({ ...base, ok: false, error: errMsg(e), hash: (e as any)?.hash });
    }
  }
  return { batches };
}

/** Send each selected wallet's entire SOL balance (minus the fee) to one address. Tokens stay where they are. */
export async function solanaSweep(p: { wallets: string[]; to: string; priorityFee: number }): Promise<SolResult[]> {
  const to = solAddress(p.to, "destination");
  const wallets = unique(p.wallets).filter((w) => w !== to);
  const fee = priorityLamports(p.priorityFee);
  const [[destination], balances] = await Promise.all([getAccounts([to], "base64"), solanaBalances(wallets)]);
  if (to === SYSTEM || (destination && (destination.owner !== SYSTEM || destination.executable)))
    throw new Error("The destination is a token or program account, not a wallet. SOL sent there could be lost");
  return mapLimit(balances, CONCURRENCY, async (b): Promise<SolResult> => {
    try {
      const value = b.native - SIGNATURE_FEE - fee;
      if (value <= 0n) return { address: b.address, ok: false, error: "Balance too low to cover the fee" };
      const instructions = [...budget(TRANSFER_COMPUTE, fee), transferIx(b.address, to, value)];
      const recent = await recentBlockhash();
      await simulate(b.address, instructions, recent);
      return { address: b.address, ok: true, hash: await send(b.address, instructions, recent), amountIn: value.toString() };
    } catch (e) {
      return { address: b.address, ok: false, error: errMsg(e), hash: (e as any)?.hash };
    }
  });
}
