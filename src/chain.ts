// Read-side chain access: token info, balances, route discovery and quoting.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient, encodeAbiParameters, getAddress, keccak256, parseAbiItem, parseEther, parseEventLogs, toHex,
  type Address, type Hex,
} from "viem";
import {
  CHAINS, MULTICALL3, V4_DYNAMIC_FEE, ZERO, erc20Abi, multicallAbi, positionManagerAbi, stateViewAbi,
  v2FactoryAbi, v2RouterAbi, v3FactoryAbi, v3QuoterAbi, v4QuoterAbi, type ChainConfig, type ChainKey,
} from "./config.js";
import { pacedHttp } from "./rpc.js";
import { readSavedRpc, saveRpc } from "./settings.js";

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const POOLS_FILE = join(DATA_DIR, "pools.json"); // resolved v4 pool settings; these never change on-chain
const makeClient = (cfg: ChainConfig, url: string) => createPublicClient({ chain: cfg.chain, transport: pacedHttp(url) });

/** One supported chain with its active RPC (dashboard setting > env > public RPC) and route cache. */
export type Ctx = { cfg: ChainConfig; rpcUrl: string; pub: ReturnType<typeof makeClient>; routes: Map<string, Route[]> };

const makeCtx = (key: ChainKey): Ctx => {
  const cfg = CHAINS[key];
  const rpcUrl = readSavedRpc(key) || cfg.defaultRpc;
  return { cfg, rpcUrl, pub: makeClient(cfg, rpcUrl), routes: new Map() };
};
const contexts: Record<ChainKey, Ctx> = { elysium: makeCtx("elysium"), bnb: makeCtx("bnb"), ink: makeCtx("ink") };

/** Every request names its chain explicitly - there is no default, so a trade can't land on the wrong one. */
export function getCtx(key: unknown): Ctx {
  if (typeof key !== "string" || !Object.hasOwn(contexts, key)) throw new Error("Unknown or missing chain");
  return contexts[key as ChainKey];
}

/** Switch a chain's RPC at runtime (empty string = back to default). Rejects endpoints for a different chain. */
export async function setRpc(ctx: Ctx, url: string) {
  const { cfg } = ctx;
  const next = url.trim() || cfg.defaultRpc;
  if (!/^https?:\/\//.test(next)) throw new Error("RPC URL must start with http:// or https://");
  const client = makeClient(cfg, next);
  const id = await client.getChainId();
  if (id !== cfg.chain.id) throw new Error(`That RPC is chain ${id}, not ${cfg.chain.name} (${cfg.chain.id})`);
  saveRpc(cfg.key, url.trim());
  ctx.rpcUrl = next;
  ctx.pub = client;
}

export type PoolKey = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
/** One v4 pool on the way from the native coin (or its wrapped form, which the router wraps/unwraps) to the token. `zeroForOne` is the buy direction; sells run the hops backwards. */
export type Hop = { key: PoolKey; zeroForOne: boolean };
export type Route =
  | { id: string; kind: "v2"; router: Address; label: string; warn?: string }
  | { id: string; kind: "v3"; router: Address; quoter: Address; fee: number; label: string; warn?: string }
  | { id: string; kind: "v4"; hops: Hop[]; label: string; warn?: string };
export type RouteWithQuote = Route & { probeOut: string | null };
export type Side = "buy" | "sell";

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

export async function getTokenInfo({ cfg, pub }: Ctx, token: Address) {
  const c = { address: token, abi: erc20Abi } as const;
  const [name, symbol, decimals, totalSupply] = await pub.multicall({
    contracts: [
      { ...c, functionName: "name" },
      { ...c, functionName: "symbol" },
      { ...c, functionName: "decimals" },
      { ...c, functionName: "totalSupply" },
    ],
  });
  if (decimals.status !== "success") throw new Error(`Not an ERC-20 token on ${cfg.chain.name} (decimals() failed)`);
  return {
    address: token,
    name: name.status === "success" ? name.result : "?",
    symbol: symbol.status === "success" ? symbol.result : "?",
    decimals: decimals.result,
    totalSupply: totalSupply.status === "success" ? totalSupply.result.toString() : "0",
  };
}

export async function getBalances({ pub }: Ctx, wallets: Address[], token?: Address) {
  if (!wallets.length) return [];
  // allowFailure: false - a failed RPC call must surface as an error, never as a zero balance.
  const res = await pub.multicall({
    allowFailure: false,
    contracts: wallets.flatMap((w) => [
      { address: MULTICALL3, abi: multicallAbi, functionName: "getEthBalance", args: [w] } as const,
      ...(token ? [{ address: token, abi: erc20Abi, functionName: "balanceOf", args: [w] } as const] : []),
    ]),
  });
  const step = token ? 2 : 1;
  return wallets.map((address, i) => ({
    address,
    native: res[i * step] as bigint,
    token: token ? (res[i * step + 1] as bigint) : 0n,
  }));
}

const initializeEvent = parseAbiItem(
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
);

const pct = (fee: number) => `${(fee / 10_000).toFixed(fee % 100 ? 4 : 2).replace(/\.?0+$/, "")}%`;

// fee / tickSpacing pairs the Uniswap interface creates pools with.
const V4_STANDARD_TIERS = [[100, 1], [500, 10], [3000, 60], [10000, 200]] as const;

const v4PoolId = (k: PoolKey) => keccak256(encodeAbiParameters(
  [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
  [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
));

type V4Pool = { id: string; key: PoolKey; liquidityUsd?: number };

/** Standard hookless pools for a pair that exist on-chain. */
async function standardV4Pools({ cfg: { v4 }, pub }: Ctx, a: Address, b: Address): Promise<V4Pool[]> {
  const [currency0, currency1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  const pools = V4_STANDARD_TIERS.map(([fee, tickSpacing]) => {
    const key: PoolKey = { currency0, currency1, fee, tickSpacing, hooks: ZERO };
    return { id: v4PoolId(key), key };
  });
  const slots = await pub.multicall({
    allowFailure: false,
    contracts: pools.map((p) => ({ address: v4.stateView!, abi: stateViewAbi, functionName: "getSlot0", args: [p.id] }) as const),
  });
  return pools.filter((_, i) => slots[i][0] > 0n);
}

function savedPools(): Record<string, PoolKey> {
  try {
    return JSON.parse(readFileSync(POOLS_FILE, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Settings of a v4 pool from its id: the PositionManager knows pools that were funded through it; for the rest
 * (launchpads) read the creation event from the block with the creation timestamp. That needs only block and
 * receipt lookups, which RPCs allow where they refuse wide log searches. The id is a hash of the settings,
 * so a wrong result is always detected.
 */
async function resolvePoolKey({ cfg: { v4 }, pub }: Ctx, id: Hex, createdAt: bigint): Promise<PoolKey | null> {
  const [currency0, currency1, fee, tickSpacing, hooks] = await pub.readContract({
    address: v4.lookup!.positionManager, abi: positionManagerAbi, functionName: "poolKeys", args: [id.slice(0, 52) as Hex],
  });
  const known: PoolKey = { currency0, currency1, fee, tickSpacing, hooks };
  if (v4PoolId(known) === id) return known;

  const head = await pub.getBlock();
  let hi = head.number;
  let lo = hi - (head.timestamp - createdAt) * 5n; // blocks are never faster than 0.2s
  if (lo < 1n) lo = 1n;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if ((await pub.getBlock({ blockNumber: mid })).timestamp < createdAt) lo = mid + 1n;
    else hi = mid;
  }
  for (let n = lo; n < lo + 5n && n <= head.number; n++) { // several blocks can share one timestamp
    const receipts = await pub.request({ method: "eth_getBlockReceipts" as any, params: [toHex(n)] as any }) as { logs: any[] }[] | null;
    const logs = (receipts ?? []).flatMap((r) => r.logs).filter((l) => l.address.toLowerCase() === v4.poolManager.toLowerCase());
    for (const { args: a } of parseEventLogs({ abi: [initializeEvent], logs })) {
      const key: PoolKey = { currency0: a.currency0, currency1: a.currency1, fee: a.fee, tickSpacing: a.tickSpacing, hooks: a.hooks };
      if (a.id === id && v4PoolId(key) === id) return key;
    }
  }
  return null;
}

/** Largest v4 pools DexScreener lists for the token. Only the token address is sent. */
async function listedV4Pools(ctx: Ctx, token: Address): Promise<{ pools: V4Pool[]; note?: string }> {
  const { lookup } = ctx.cfg.v4;
  if (!lookup) return { pools: [] };
  let listed: { id: Hex; createdAt: bigint; liquidityUsd: number }[];
  try {
    const res = await fetch(`https://api.dexscreener.com/token-pairs/v1/${lookup.dexScreenerChain}/${token}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    listed = ((await res.json()) as any[])
      .filter((p) => p.dexId === "uniswap" && /^0x[0-9a-f]{64}$/.test(p.pairAddress) && p.pairCreatedAt > 0)
      .map((p) => ({ id: p.pairAddress, createdAt: BigInt(Math.floor(p.pairCreatedAt / 1000)), liquidityUsd: Number(p.liquidity?.usd) || 0 }))
      .sort((x, y) => y.liquidityUsd - x.liquidityUsd)
      .slice(0, 5);
  } catch {
    return { pools: [], note: "DexScreener could not be reached, so custom Uniswap v4 pools may be missing. Load the token again to retry." };
  }
  const saved = savedPools();
  let failed = 0;
  const pools = await mapLimit(listed, 2, async ({ id, createdAt, liquidityUsd }): Promise<V4Pool | null> => {
    const key = saved[id] && v4PoolId(saved[id]) === id ? saved[id] : await resolvePoolKey(ctx, id, createdAt).catch(() => null);
    if (!key) failed++;
    return key && { id, key, liquidityUsd };
  });
  const ok = pools.filter((p) => p !== null);
  if (ok.some((p) => !saved[p.id])) {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(POOLS_FILE, JSON.stringify({ ...savedPools(), ...Object.fromEntries(ok.map((p) => [p.id, p.key])) }));
  }
  return { pools: ok, note: failed ? `${failed} Uniswap v4 pool(s) could not be read from this RPC and are not shown.` : undefined };
}

const symbolOf = ({ pub }: Ctx, token: Address) =>
  pub.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => `${token.slice(0, 8)}…`);

/** Deepest standard v4 pool between the native coin and `quoteToken`, judged by a 1-coin swap. */
async function nativeHop(ctx: Ctx, quoteToken: Address): Promise<Hop | null> {
  let best: { hop: Hop; out: bigint } | null = null;
  for (const { key } of await standardV4Pools(ctx, ZERO, quoteToken)) {
    const hop = { key, zeroForOne: true };
    const out = await quoteHop(ctx, hop, "buy", parseEther("1")).catch(() => 0n);
    if (out > (best?.out ?? 0n)) best = { hop, out };
  }
  return best?.hop ?? null;
}

async function findV4Routes(ctx: Ctx, token: Address): Promise<{ routes: Route[]; note?: string }> {
  const { cfg: { v4, wrapped }, pub } = ctx;
  let pools: V4Pool[];
  let note: string | undefined;
  if (v4.stateView) {
    const [standard, listed] = await Promise.all([standardV4Pools(ctx, ZERO, token), listedV4Pools(ctx, token)]);
    pools = [...listed.pools, ...standard.filter((s) => !listed.pools.some((l) => l.id === s.id))];
    note = listed.note;
  } else {
    const logs = await pub.getLogs({ address: v4.poolManager, event: initializeEvent, args: { currency0: ZERO, currency1: token }, fromBlock: 0n, toBlock: "latest" });
    pools = logs.flatMap(({ args: a }) =>
      a.fee === undefined || a.tickSpacing === undefined || !a.hooks || !a.id
        ? []
        : [{ id: a.id, key: { currency0: ZERO, currency1: token, fee: a.fee, tickSpacing: a.tickSpacing, hooks: a.hooks } }]);
  }
  const viaHops = new Map<Address, Promise<Hop | null>>();
  const routes = await Promise.all(pools.map(async ({ id, key, liquidityUsd }): Promise<Route | null> => {
    const tokenIs1 = key.currency1 === token;
    if (!tokenIs1 && key.currency0 !== token) return null;
    const other = tokenIs1 ? key.currency0 : key.currency1;
    const hops: Hop[] = [{ key, zeroForOne: tokenIs1 }];
    let via = "";
    if (other === wrapped) {
      via = ` · ${ctx.cfg.chain.nativeCurrency.symbol} wrapped`;
    } else if (other !== ZERO) {
      if (!viaHops.has(other)) viaHops.set(other, nativeHop(ctx, other));
      const first = await viaHops.get(other)!;
      if (!first) return null;
      hops.unshift(first);
      via = ` · via ${await symbolOf(ctx, other)}`;
    }
    const dynamic = key.fee === V4_DYNAMIC_FEE;
    const hooked = key.hooks !== ZERO;
    const warns: string[] = [];
    if (!dynamic && key.fee > 50_000) warns.push(`pool swap fee is ${pct(key.fee)}`);
    if (hooked) warns.push("pool has a custom hook contract that can change fees or block swaps");
    if (liquidityUsd !== undefined && liquidityUsd < 1000) warns.push(`pool holds only about $${Math.round(liquidityUsd)}`);
    const size = liquidityUsd === undefined ? "" : ` · $${Math.round(liquidityUsd).toLocaleString("en-US")} liquidity`;
    return {
      id: `v4-${id}`,
      kind: "v4",
      hops,
      label: `${v4.label}${via} · ${dynamic ? "dynamic fee" : pct(key.fee)}${hooked ? ` · hook ${key.hooks.slice(0, 8)}…` : ""}${size}`,
      warn: warns.join("; ") || undefined,
    };
  }));
  return { routes: routes.filter((r) => r !== null), note };
}

/** Find native<->token routes on the chain's v2 / v3 DEXes and Uniswap v4. */
async function findRoutes(ctx: Ctx, token: Address): Promise<{ routes: Route[]; note?: string }> {
  const { cfg, pub } = ctx;
  const routes: Route[] = [];
  const v3 = cfg.v3.flatMap((dex) => dex.fees.map((fee) => ({ dex, fee })));
  const [pairs, pools, v4] = await Promise.all([
    Promise.all(cfg.v2.map((dex) => pub.readContract({ address: dex.factory, abi: v2FactoryAbi, functionName: "getPair", args: [cfg.wrapped, token] }))),
    pub.multicall({
      allowFailure: false, // otherwise an RPC hiccup would silently hide pools
      contracts: v3.map(({ dex, fee }) => ({ address: dex.factory, abi: v3FactoryAbi, functionName: "getPool", args: [cfg.wrapped, token, fee] }) as const),
    }),
    findV4Routes(ctx, token),
  ]);
  cfg.v2.forEach((dex, i) => {
    if (pairs[i] !== ZERO) routes.push({ id: dex.id, kind: "v2", router: dex.router, label: dex.label });
  });
  v3.forEach(({ dex, fee }, i) => {
    if (pools[i] !== ZERO)
      routes.push({ id: `${dex.id}-${fee}`, kind: "v3", router: dex.router, quoter: dex.quoter, fee, label: `${dex.label} · ${pct(fee)}` });
  });
  return { routes: [...routes, ...v4.routes], note: v4.note };
}

async function quoteHop({ cfg, pub }: Ctx, { key, zeroForOne }: Hop, side: Side, amountIn: bigint): Promise<bigint> {
  const { result } = await pub.simulateContract({
    address: cfg.v4.quoter, abi: v4QuoterAbi, functionName: "quoteExactInputSingle",
    args: [{ poolKey: key, zeroForOne: side === "buy" ? zeroForOne : !zeroForOne, exactAmount: amountIn, hookData: "0x" }],
  });
  return result[0];
}

export async function quote(ctx: Ctx, route: Route, token: Address, side: Side, amountIn: bigint): Promise<bigint> {
  const { cfg, pub } = ctx;
  if (amountIn <= 0n) return 0n;
  const [tokenIn, tokenOut] = side === "buy" ? [cfg.wrapped, token] : [token, cfg.wrapped];
  if (route.kind === "v2") {
    const out = await pub.readContract({ address: route.router, abi: v2RouterAbi, functionName: "getAmountsOut", args: [amountIn, [tokenIn, tokenOut]] });
    return out[1];
  }
  if (route.kind === "v3") {
    const { result } = await pub.simulateContract({
      address: route.quoter, abi: v3QuoterAbi, functionName: "quoteExactInputSingle",
      args: [{ tokenIn, tokenOut, amountIn, fee: route.fee, sqrtPriceLimitX96: 0n }],
    });
    return result[0];
  }
  let amount = amountIn;
  for (const hop of side === "buy" ? route.hops : [...route.hops].reverse()) amount = await quoteHop(ctx, hop, side, amount);
  return amount;
}

/** Discover routes and rank them by how many tokens a 0.01 native-coin probe buy returns. */
export async function discoverRoutes(ctx: Ctx, tokenRaw: string): Promise<{ routes: RouteWithQuote[]; note?: string }> {
  const token = getAddress(tokenRaw);
  const { routes, note } = await findRoutes(ctx, token);
  ctx.routes.set(token, routes);
  const probe = parseEther("0.01");
  const quoted = await mapLimit(routes, 8, async (r) => {
    try {
      return { ...r, probeOut: (await quote(ctx, r, token, "buy", probe)).toString() };
    } catch {
      return { ...r, probeOut: null };
    }
  });
  return { routes: quoted.sort((a, b) => (BigInt(b.probeOut ?? 0) > BigInt(a.probeOut ?? 0) ? 1 : -1)), note };
}

export async function getRoute(ctx: Ctx, tokenRaw: string, routeId: string): Promise<Route> {
  const token = getAddress(tokenRaw);
  let routes = ctx.routes.get(token);
  if (!routes) {
    ({ routes } = await findRoutes(ctx, token));
    ctx.routes.set(token, routes);
  }
  const route = routes.find((r) => r.id === routeId);
  if (!route) throw new Error("Unknown route - reload the token");
  return route;
}

/**
 * Quote a batch of same-direction swaps that will land one after another. Each wallet's
 * expected output is the marginal output of its slice, so slippage limits account for the
 * price impact of the wallets ahead of it in the batch.
 */
export async function quoteBatch(ctx: Ctx, route: Route, token: Address, side: Side, amounts: bigint[]): Promise<bigint[]> {
  const cumulative: bigint[] = [];
  let sum = 0n;
  for (const a of amounts) cumulative.push((sum += a));
  const cumOut = await mapLimit(cumulative, 8, (c) => quote(ctx, route, token, side, c));
  return cumOut.map((o, i) => o - (i ? cumOut[i - 1] : 0n));
}

export async function chainStatus({ cfg, pub, rpcUrl }: Ctx) {
  const block = await pub.getBlock();
  return { chainId: cfg.chain.id, block: block.number.toString(), baseFeeGwei: Number(block.baseFeePerGas ?? 0n) / 1e9, rpc: new URL(rpcUrl).host };
}
