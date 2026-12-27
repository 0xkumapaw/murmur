// Write-side: multi-wallet buy / sell, native-coin distribution and sweep.
import {
  encodeAbiParameters, encodeFunctionData, getAddress, keccak256, maxUint256, parseEther, parseGwei,
  type Address, type Hex,
} from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import {
  PERMIT2, ZERO, disperseAbi, erc20Abi, l1FeeOracleAbi, permit2Abi, swapRouter02Abi, universalRouterAbi, v2RouterAbi,
} from "./config.js";
import { getBalances, getRoute, mapLimit, quoteBatch, type Ctx, type Hop, type Route, type Side } from "./chain.js";
import { getAccount } from "./vault.js";

const CONCURRENCY = 10;
// Recipient placeholders understood by SwapRouter02 and the Universal Router.
const MSG_SENDER: Address = "0x0000000000000000000000000000000000000001";
const ADDRESS_THIS: Address = "0x0000000000000000000000000000000000000002";
const MAX_UINT160 = (1n << 160n) - 1n;
const MAX_UINT48 = (1n << 48n) - 1n;

type Tx = { to: Address; data: Hex; value: bigint };
type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
export type WalletResult = {
  address: Address; ok: boolean; hash?: Hex; error?: string; amountIn?: string; expectedOut?: string; minOut?: string;
};

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 300);
const errMsg = (e: unknown) => ((e as any)?.shortMessage || (e as any)?.message || String(e)).slice(0, 300);

/** All chains order transactions by priority fee. Elysium has a 0.5 gwei base fee floor; BNB has no base fee but a minimum tip. */
async function getFees({ cfg, pub }: Ctx, priorityGwei: number): Promise<Fees> {
  if (!(priorityGwei >= 0) || priorityGwei > 1000) throw new Error("Priority fee must be 0-1000 gwei");
  const block = await pub.getBlock();
  const tip = parseGwei(String(Math.max(priorityGwei, cfg.minTipGwei)));
  return { maxFeePerGas: (block.baseFeePerGas ?? parseGwei("0.5")) * 2n + tip, maxPriorityFeePerGas: tip };
}

/** Sign locally and submit. The hash is known up front, so a lost reply can be told apart from a refused transaction. */
async function submit({ cfg, pub }: Ctx, account: PrivateKeyAccount, tx: { to: Address; data?: Hex; value: bigint }, gas: bigint, fees: Fees): Promise<Hex> {
  const nonce = await pub.getTransactionCount({ address: account.address, blockTag: "pending" });
  const serializedTransaction = await account.signTransaction({ ...tx, ...fees, gas, nonce, chainId: cfg.chain.id, type: "eip1559" });
  const hash = keccak256(serializedTransaction);
  try {
    await pub.sendRawTransaction({ serializedTransaction });
  } catch (e) {
    if (!(await pub.getTransaction({ hash }).catch(() => null))) throw e; // otherwise it did get through
  }
  return hash;
}

/** Wait for a sent transaction. Errors carry the hash, so the dashboard links it instead of just inviting a retry. */
async function confirm({ pub }: Ctx, hash: Hex) {
  const receipt = await pub.waitForTransactionReceipt({ hash, pollingInterval: 500, timeout: 60_000 }).catch(() => {
    throw Object.assign(new Error("Sent, but not confirmed yet. Check the link before retrying"), { hash });
  });
  if (receipt.status !== "success") throw Object.assign(new Error("Transaction reverted on-chain"), { hash });
}

async function send(ctx: Ctx, account: PrivateKeyAccount, tx: Tx, fees: Fees): Promise<Hex> {
  // Estimating first surfaces reverts (bad slippage, blocked sells, no funds) before any gas is spent.
  const gas = await ctx.pub.estimateGas({ account: account.address, ...tx });
  const hash = await submit(ctx, account, tx, (gas * 13n) / 10n, fees);
  await confirm(ctx, hash);
  return hash;
}

// ---------- swap calldata ----------

const poolKeyType = {
  type: "tuple",
  name: "poolKey",
  components: [
    { name: "currency0", type: "address" },
    { name: "currency1", type: "address" },
    { name: "fee", type: "uint24" },
    { name: "tickSpacing", type: "int24" },
    { name: "hooks", type: "address" },
  ],
} as const;

/**
 * Universal Router V4_SWAP: one SWAP_EXACT_IN_SINGLE per hop, then SETTLE_ALL + TAKE_ALL. Hops after the first
 * use amountIn 0 (OPEN_DELTA = everything the previous hop produced); only the final output has a minimum,
 * so the whole route either meets it or reverts.
 * Wallets only ever hold the native coin, so for pools against its wrapped form the router wraps before a buy
 * (and settles from its own balance) or takes the output itself and unwraps it to the wallet after a sell.
 */
function v4Swap(wrapped: Address, side: Side, path: Hop[], amountIn: bigint, minOut: bigint): Hex {
  const ends = ({ key, zeroForOne }: Hop) => (zeroForOne ? [key.currency0, key.currency1] : [key.currency1, key.currency0]);
  const currencyIn = ends(path[0])[0];
  const currencyOut = ends(path[path.length - 1])[1];
  const swaps = path.map(({ key, zeroForOne }, i) => encodeAbiParameters(
    [{ type: "tuple", components: [poolKeyType, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" }, { name: "amountOutMinimum", type: "uint128" }, { name: "hookData", type: "bytes" }] }],
    [{ poolKey: key, zeroForOne, amountIn: i === 0 ? amountIn : 0n, amountOutMinimum: i === path.length - 1 ? minOut : 0n, hookData: "0x" }],
  ));
  const pair = [{ type: "address" }, { type: "uint256" }] as const;
  const wrapIn = side === "buy" && currencyIn === wrapped;
  const unwrapOut = side === "sell" && currencyOut === wrapped;
  const [settleAction, settle] = wrapIn
    ? ["0b", encodeAbiParameters([...pair, { type: "bool" }], [currencyIn, amountIn, false])] // SETTLE, payer = router
    : ["0c", encodeAbiParameters(pair, [currencyIn, amountIn])]; // SETTLE_ALL
  const [takeAction, take] = unwrapOut
    ? ["0e", encodeAbiParameters([{ type: "address" }, ...pair], [currencyOut, ADDRESS_THIS, 0n])] // TAKE, 0 = everything owed
    : ["0f", encodeAbiParameters(pair, [currencyOut, minOut])]; // TAKE_ALL
  const inputs = [encodeAbiParameters(
    [{ type: "bytes" }, { type: "bytes[]" }],
    [`0x${"06".repeat(path.length)}${settleAction}${takeAction}`, [...swaps, settle, take]],
  )];
  let commands: Hex = "0x10";
  if (wrapIn) {
    commands = "0x0b10"; // WRAP_ETH, V4_SWAP
    inputs.unshift(encodeAbiParameters(pair, [ADDRESS_THIS, amountIn]));
  } else if (unwrapOut) {
    commands = "0x100c"; // V4_SWAP, UNWRAP_WETH (enforces minOut)
    inputs.push(encodeAbiParameters(pair, [MSG_SENDER, minOut]));
  }
  return encodeFunctionData({ abi: universalRouterAbi, functionName: "execute", args: [commands, inputs, deadline()] });
}

export function buildBuy({ cfg }: Ctx, route: Route, token: Address, amountIn: bigint, minOut: bigint, to: Address): Tx {
  if (route.kind === "v2")
    return {
      to: route.router, value: amountIn,
      data: encodeFunctionData({ abi: v2RouterAbi, functionName: "swapExactETHForTokensSupportingFeeOnTransferTokens", args: [minOut, [cfg.wrapped, token], to, deadline()] }),
    };
  if (route.kind === "v3")
    return {
      to: route.router, value: amountIn,
      data: encodeFunctionData({
        abi: swapRouter02Abi, functionName: "exactInputSingle",
        args: [{ tokenIn: cfg.wrapped, tokenOut: token, fee: route.fee, recipient: to, amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }],
      }),
    };
  return { to: cfg.v4.universalRouter, value: amountIn, data: v4Swap(cfg.wrapped, "buy", route.hops, amountIn, minOut) };
}

export function buildSell({ cfg }: Ctx, route: Route, token: Address, amountIn: bigint, minOut: bigint, to: Address): Tx {
  if (route.kind === "v2")
    return {
      to: route.router, value: 0n,
      data: encodeFunctionData({ abi: v2RouterAbi, functionName: "swapExactTokensForETHSupportingFeeOnTransferTokens", args: [amountIn, minOut, [token, cfg.wrapped], to, deadline()] }),
    };
  if (route.kind === "v3") {
    const swap = encodeFunctionData({
      abi: swapRouter02Abi, functionName: "exactInputSingle",
      args: [{ tokenIn: token, tokenOut: cfg.wrapped, fee: route.fee, recipient: ADDRESS_THIS, amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }],
    });
    const unwrap = encodeFunctionData({ abi: swapRouter02Abi, functionName: "unwrapWETH9", args: [minOut, to] });
    return { to: route.router, value: 0n, data: encodeFunctionData({ abi: swapRouter02Abi, functionName: "multicall", args: [[swap, unwrap]] }) };
  }
  return { to: cfg.v4.universalRouter, value: 0n, data: v4Swap(cfg.wrapped, "sell", [...route.hops].reverse().map((h) => ({ ...h, zeroForOne: !h.zeroForOne })), amountIn, minOut) };
}

/** Make sure the router can pull `amount` of token from the wallet (v4 goes through Permit2). */
async function ensureApprovals(ctx: Ctx, account: PrivateKeyAccount, route: Route, token: Address, amount: bigint, fees: Fees) {
  const { pub } = ctx;
  const { universalRouter } = ctx.cfg.v4;
  const owner = account.address;
  const spender = route.kind === "v4" ? PERMIT2 : route.router;
  const allowance = await pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
  if (allowance < amount)
    await send(ctx, account, { to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] }) }, fees);
  if (route.kind !== "v4") return;
  const [p2amount, expiration] = await pub.readContract({ address: PERMIT2, abi: permit2Abi, functionName: "allowance", args: [owner, token, universalRouter] });
  if (p2amount < amount || BigInt(expiration) < BigInt(Math.floor(Date.now() / 1000) + 600))
    await send(ctx, account, {
      to: PERMIT2, value: 0n,
      data: encodeFunctionData({ abi: permit2Abi, functionName: "approve", args: [token, universalRouter, MAX_UINT160, Number(MAX_UINT48)] }),
    }, fees);
}

// ---------- batch operations ----------

export type TradeParams = { token: string; routeId: string; wallets: string[]; slippagePct: number; priorityGwei: number };

function slippageBps(pct: number): bigint {
  if (!(pct > 0) || pct > 100) throw new Error("Slippage must be between 0 and 100%");
  return BigInt(Math.round(pct * 100));
}

function uniqueAddresses(list: string[]): Address[] {
  const out = [...new Set(list.map((a) => getAddress(a)))];
  if (!out.length) throw new Error("Select at least one wallet");
  return out;
}

/** Run one swap per wallet in parallel; failures are reported per wallet, never thrown. */
async function runBatch(
  wallets: Address[], amounts: bigint[], expected: bigint[], bps: bigint,
  exec: (account: PrivateKeyAccount, amountIn: bigint, minOut: bigint) => Promise<Hex>,
): Promise<WalletResult[]> {
  return mapLimit(wallets, CONCURRENCY, async (address, i) => {
    const amountIn = amounts[i];
    const minOut = (expected[i] * (10_000n - bps)) / 10_000n;
    const base = { address, amountIn: amountIn.toString(), expectedOut: expected[i].toString(), minOut: minOut.toString() };
    if (amountIn <= 0n) return { ...base, ok: false, error: "Nothing to trade (zero balance)" };
    try {
      return { ...base, ok: true, hash: await exec(getAccount(address), amountIn, minOut) };
    } catch (e) {
      return { ...base, ok: false, error: errMsg(e), hash: (e as any)?.hash };
    }
  });
}

/** Buy with every selected wallet. `mode: "fixed"` = `amount` native coin each; `"percent"` = % of each wallet's native balance. */
export async function multiBuy(ctx: Ctx, p: TradeParams & { mode: "fixed" | "percent"; amount: string }): Promise<WalletResult[]> {
  const token = getAddress(p.token);
  const wallets = uniqueAddresses(p.wallets);
  const bps = slippageBps(p.slippagePct);
  const [route, fees, balances] = await Promise.all([getRoute(ctx, token, p.routeId), getFees(ctx, p.priorityGwei), getBalances(ctx, wallets)]);
  const { gasReserve } = ctx.cfg;
  let amounts: bigint[];
  if (p.mode === "percent") {
    const pct = Number(p.amount);
    if (!(pct > 0) || pct > 100) throw new Error("Percent must be between 0 and 100");
    amounts = balances.map((b) => {
      const spendable = b.native > gasReserve ? b.native - gasReserve : 0n;
      return (spendable * BigInt(Math.round(pct * 100))) / 10_000n;
    });
  } else {
    const each = parseEther(p.amount);
    if (each <= 0n) throw new Error("Amount must be greater than 0");
    amounts = wallets.map(() => each);
  }
  const expected = await quoteBatch(ctx, route, token, "buy", amounts);
  return runBatch(wallets, amounts, expected, bps, (account, amountIn, minOut) =>
    send(ctx, account, buildBuy(ctx, route, token, amountIn, minOut, account.address), fees));
}

/** Sell `percent` of each selected wallet's token balance back to the native coin. */
export async function multiSell(ctx: Ctx, p: TradeParams & { percent: number }): Promise<WalletResult[]> {
  const token = getAddress(p.token);
  const wallets = uniqueAddresses(p.wallets);
  const bps = slippageBps(p.slippagePct);
  if (!(p.percent > 0) || p.percent > 100) throw new Error("Percent must be between 0 and 100");
  const [route, fees, balances] = await Promise.all([getRoute(ctx, token, p.routeId), getFees(ctx, p.priorityGwei), getBalances(ctx, wallets, token)]);
  const amounts = balances.map((b) => (p.percent === 100 ? b.token : (b.token * BigInt(Math.round(p.percent * 100))) / 10_000n));
  if (amounts.every((a) => a === 0n)) throw new Error("None of the selected wallets hold this token");
  const expected = await quoteBatch(ctx, route, token, "sell", amounts);
  return runBatch(wallets, amounts, expected, bps, async (account, amountIn, minOut) => {
    await ensureApprovals(ctx, account, route, token, amountIn, fees);
    return send(ctx, account, buildSell(ctx, route, token, amountIn, minOut, account.address), fees);
  });
}

/** Fund many wallets from one in a single transaction (Disperse contract). */
export async function distribute(ctx: Ctx, p: { from: string; wallets: string[]; amountEach: string; priorityGwei: number }) {
  const recipients = uniqueAddresses(p.wallets).filter((w) => w !== getAddress(p.from));
  if (!recipients.length) throw new Error("Select at least one wallet other than the funding wallet");
  const each = parseEther(p.amountEach);
  if (each <= 0n) throw new Error("Amount must be greater than 0");
  const fees = await getFees(ctx, p.priorityGwei);
  const hash = await send(ctx, getAccount(p.from), {
    to: ctx.cfg.disperse, value: each * BigInt(recipients.length),
    data: encodeFunctionData({ abi: disperseAbi, functionName: "disperseEther", args: [recipients, recipients.map(() => each)] }),
  }, fees);
  return { hash, recipients: recipients.length, total: (each * BigInt(recipients.length)).toString() };
}

/** Upper bound of what an OP Stack chain charges a plain transfer on top of gas; nodes reject transactions that can't cover it. */
async function transferL1Fee({ cfg, pub }: Ctx, gas: bigint): Promise<bigint> {
  if (!cfg.l1FeeOracle) return 0n;
  const oracle = { address: cfg.l1FeeOracle, abi: l1FeeOracleAbi } as const;
  const [l1, operator] = await pub.multicall({
    allowFailure: false,
    contracts: [
      { ...oracle, functionName: "getL1FeeUpperBound", args: [120n] }, // bytes in a transfer, rounded up
      { ...oracle, functionName: "getOperatorFee", args: [gas] },
    ],
  });
  return l1 * 2n + operator; // the L1 price can rise before the transaction lands
}

/** Send each selected wallet's entire native balance (minus gas) to one address. */
export async function sweep(ctx: Ctx, p: { wallets: string[]; to: string; priorityGwei: number }): Promise<WalletResult[]> {
  const { pub } = ctx;
  const to = getAddress(p.to);
  if (to === ZERO) throw new Error("Invalid destination");
  const wallets = uniqueAddresses(p.wallets).filter((w) => w !== to);
  const [fees, balances] = await Promise.all([getFees(ctx, p.priorityGwei), getBalances(ctx, wallets)]);
  return mapLimit(balances, CONCURRENCY, async (b) => {
    try {
      const account = getAccount(b.address);
      const gas = ((await pub.estimateGas({ account: b.address, to, value: 1n })) * 12n) / 10n;
      const value = b.native - gas * fees.maxFeePerGas - (await transferL1Fee(ctx, gas));
      if (value <= 0n) return { address: b.address, ok: false, error: "Balance too low to cover gas" };
      const hash = await submit(ctx, account, { to, value }, gas, fees);
      await confirm(ctx, hash);
      return { address: b.address, ok: true, hash, amountIn: value.toString() };
    } catch (e) {
      return { address: b.address, ok: false, error: errMsg(e), hash: (e as any)?.hash };
    }
  });
}

// ---------- moving to new wallets ----------

export type MoveStep = { ok: boolean; token?: Address; amount?: string; hash?: Hex; error?: string };
export type MoveResult = { address: Address; to: Address; ok: boolean; steps: MoveStep[] };

/** Send a wallet's whole balance of one token. Returns null if it holds none; throws unless the wallet ends up with none. */
async function moveToken(ctx: Ctx, account: PrivateKeyAccount, token: Address, to: Address, fees: Fees) {
  const balanceOf = () => ctx.pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
  const amount = await balanceOf();
  if (amount === 0n) return null;
  if ((await ctx.pub.getBalance({ address: account.address })) < 21_000n * fees.maxFeePerGas) // less than any transaction costs
    throw new Error(`No ${ctx.cfg.chain.nativeCurrency.symbol} for gas. Send this wallet a little first`);
  const hash = await send(ctx, account, { to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }) }, fees);
  // Some tokens refuse a transfer without reverting. The RPC can also lag a moment behind the receipt, so ask a few times.
  for (let tries = 0; (await balanceOf().catch(() => 1n)) > 0n; tries++) {
    if (tries === 4) throw Object.assign(new Error("Transfer confirmed, but the wallet still holds some of this token"), { hash });
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { amount: amount.toString(), hash };
}

/** Send everything a wallet has left in native coin. Returns null if that is not even enough for the gas. */
async function moveNative(ctx: Ctx, account: PrivateKeyAccount, to: Address, fees: Fees) {
  const { pub } = ctx;
  const balance = await pub.getBalance({ address: account.address });
  if (balance === 0n) return null;
  const gas = await pub.estimateGas({ account: account.address, to, value: 1n });
  // With the tip equal to the fee cap the gas price is exact, so nothing is refunded and left behind.
  const price = fees.maxFeePerGas;
  const value = balance - gas * price - (await transferL1Fee(ctx, gas));
  if (value <= 0n) return null;
  const hash = await submit(ctx, account, { to, value }, gas, { maxFeePerGas: price, maxPriorityFeePerGas: price });
  await confirm(ctx, hash);
  return { amount: value.toString(), hash };
}

/**
 * Empty each wallet into its own new wallet: tokens first, native coin last, since the tokens need it for gas.
 * If any token fails, that wallet keeps its native coin so the move can be repeated.
 */
export async function moveWallets(ctx: Ctx, p: { pairs: { address: string; to: string }[]; tokens: Address[]; priorityGwei: number }): Promise<MoveResult[]> {
  const fees = await getFees(ctx, p.priorityGwei);
  const jobs = p.pairs.map((pair) => ({ account: getAccount(pair.address), to: getAccount(pair.to).address })); // both keys must be ours
  return mapLimit(jobs, CONCURRENCY, async ({ account, to }) => {
    const steps: MoveStep[] = [];
    const run = async (token: Address | undefined, move: () => Promise<{ amount: string; hash: Hex } | null>) => {
      try {
        const done = await move();
        if (done) steps.push({ ok: true, token, ...done });
      } catch (e) {
        steps.push({ ok: false, token, error: errMsg(e), hash: (e as any)?.hash });
      }
    };
    for (const token of p.tokens) await run(token, () => moveToken(ctx, account, token, to, fees));
    if (steps.every((s) => s.ok)) await run(undefined, () => moveNative(ctx, account, to, fees));
    else steps.push({ ok: false, error: "Kept for gas, because a token did not move. Run the move again" });
    return { address: account.address, to, ok: steps.every((s) => s.ok), steps };
  });
}
