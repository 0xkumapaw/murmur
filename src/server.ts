// Local-only API + dashboard server. Binds to 127.0.0.1; every trading/vault route needs the
// session token issued at unlock, and requests whose Host/Origin is not localhost are rejected
// (protects against other websites or DNS-rebinding pages driving the wallets).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { getAddress, isAddress } from "viem";
import { CHAINS, PORT } from "./config.js";
import { chainStatus, discoverRoutes, getBalances, getCtx, getTokenInfo, setRpc } from "./chain.js";
import { distribute, moveWallets, multiBuy, multiSell, sweep } from "./trade.js";
import { bridge, bridgeInfo, getLeg, getSource, sourceBalances } from "./bridge.js";
import { SOLANA, setSolanaRpc, solAddress, solanaBalances, solanaRpcUrl, solanaStatus, solanaToken } from "./solana.js";
import { solanaBuy, solanaDistribute, solanaSell, solanaSweep } from "./solana-trade.js";
import * as vault from "./vault.js";

const app = express();
let session: string | null = null;

const LOCAL = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!LOCAL.has(req.headers.host ?? "") || (origin && !LOCAL.has(origin.replace(/^https?:\/\//, ""))))
    return res.status(403).json({ error: "Forbidden" });
  next();
});
app.use(express.json({ limit: "1mb" }));
app.use(express.static(join(dirname(fileURLToPath(import.meta.url)), "..", "public")));

type Handler = (req: Request, res: Response) => unknown;
const wrap = (fn: Handler) => (req: Request, res: Response) =>
  Promise.resolve()
    .then(() => fn(req, res))
    .then((out) => res.json(out ?? { ok: true }))
    .catch((e) => res.status(400).json({ error: e?.shortMessage || e?.message || String(e) }));

function auth(req: Request, res: Response, next: NextFunction) {
  const given = Buffer.from(String(req.headers["x-session"] ?? ""));
  const want = Buffer.from(session ?? "");
  if (!session || !vault.isUnlocked() || given.length !== want.length || !timingSafeEqual(given, want))
    return res.status(401).json({ error: "Locked" });
  next();
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`Missing ${name}`);
  return v.trim();
};
const addr = (v: unknown, name: string) => {
  const s = str(v, name);
  if (!isAddress(s)) throw new Error(`Invalid ${name} address`);
  return getAddress(s);
};
const isSolana = (chain: unknown) => chain === SOLANA.key;
const kindOf = (chain: unknown): vault.Kind => (isSolana(chain) ? "solana" : (getCtx(chain), "evm")); // getCtx rejects unknown chains
/** Address check for the request's chain. */
const chainAddr = (chain: unknown, v: unknown, name: string): string => (kindOf(chain) === "solana" ? solAddress(str(v, name), name) : addr(v, name));
const chainAddrs = (chain: unknown, v: unknown): string[] => {
  if (!Array.isArray(v)) throw new Error("Missing wallets");
  return v.map((a) => chainAddr(chain, a, "wallet"));
};
const addrs = (v: unknown): string[] => {
  if (!Array.isArray(v)) throw new Error("Missing wallets");
  return v.map((a) => addr(a, "wallet"));
};
const num = (v: unknown, name: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid ${name}`);
  return n;
};
const startSession = () => ({ token: (session = randomBytes(32).toString("hex")) });

// ---- open routes ----
const chainList = [
  ...Object.values(CHAINS).map((c) => ({
    key: c.key as string, kind: "evm" as vault.Kind, name: c.chain.name, symbol: c.chain.nativeCurrency.symbol, decimals: 18, explorer: c.explorer,
    priority: { min: c.minTipGwei, default: c.minTipGwei, step: 0.1, unit: "gwei" },
  })),
  {
    key: SOLANA.key, kind: "solana" as vault.Kind, name: SOLANA.name, symbol: SOLANA.symbol, decimals: SOLANA.decimals, explorer: SOLANA.explorer,
    priority: { min: 0, default: 0.0001, step: 0.0001, unit: "SOL per transaction" },
  },
];
const statusOf = async (chain: unknown) => (isSolana(chain) ? solanaStatus() : chainStatus(getCtx(chain)));
app.get("/api/status", wrap(async (req) => ({
  vaultExists: vault.vaultExists(),
  unlocked: vault.isUnlocked(),
  chains: chainList,
  bridge: bridgeInfo,
  chain: req.query.chain === undefined ? null : await statusOf(req.query.chain).catch((e) => ({ error: e?.shortMessage || e?.message || String(e) })),
})));
app.post("/api/vault/create", wrap((req) => {
  vault.createVault(str(req.body.password, "password"));
  return startSession();
}));
app.post("/api/vault/unlock", wrap((req) => {
  vault.unlock(str(req.body.password, "password"));
  return startSession();
}));

// ---- authenticated routes ----
app.use("/api", auth);
app.post("/api/vault/lock", wrap(() => {
  vault.lock();
  session = null;
}));

app.get("/api/settings", wrap((req) => {
  if (isSolana(req.query.chain)) return { rpcUrl: solanaRpcUrl(), isDefault: solanaRpcUrl() === SOLANA.defaultRpc, name: SOLANA.name };
  const { rpcUrl, cfg } = getCtx(req.query.chain);
  return { rpcUrl, isDefault: rpcUrl === cfg.defaultRpc, name: cfg.chain.name, chainId: cfg.chain.id };
}));
app.post("/api/settings/rpc", wrap(async (req) => {
  const url = typeof req.body.rpcUrl === "string" ? req.body.rpcUrl : "";
  if (isSolana(req.body.chain)) {
    await setSolanaRpc(url);
    return { rpcUrl: solanaRpcUrl() };
  }
  const ctx = getCtx(req.body.chain);
  await setRpc(ctx, url);
  return { rpcUrl: ctx.rpcUrl };
}));

app.get("/api/wallets", wrap(async (req) => {
  const { chain } = req.query;
  const list = vault.listWallets(kindOf(chain));
  const token = req.query.token === undefined ? undefined : chainAddr(chain, req.query.token, "token");
  const wallets = list.map((w) => w.address);
  const balances = isSolana(chain)
    ? await solanaBalances(wallets.map((w) => solAddress(w, "wallet")), token ? solAddress(token, "token") : undefined)
    : await getBalances(getCtx(chain), wallets.map((w) => getAddress(w)), token ? getAddress(token) : undefined);
  return list.map((w, i) => ({ ...w, native: balances[i].native.toString(), token: balances[i].token.toString() }));
}));
app.post("/api/wallets/generate", wrap((req) => vault.generateWallets(kindOf(req.body.chain), num(req.body.count, "count"), String(req.body.prefix ?? "").slice(0, 12))));
app.post("/api/wallets/import", wrap((req) => {
  const text = str(req.body.keys, "private keys");
  if (kindOf(req.body.chain) === "solana") return { added: vault.importSolanaWallets(text) };
  const keys = text.split(/[\s,;]+/);
  return { added: vault.importWallets(keys) };
}));
app.post("/api/wallets/remove", wrap((req) => vault.removeWallets(chainAddrs(req.body.chain, req.body.wallets))));
app.post("/api/wallets/rename", wrap((req) => vault.renameWallet(chainAddr(req.body.chain, req.body.address, "wallet"), String(req.body.label ?? ""))));
app.post("/api/wallets/export", wrap((req) => {
  // Re-check the password: exporting keys is the one action that exposes secrets.
  if (!vault.checkPassword(str(req.body.password, "password"))) throw new Error("Wrong password");
  return vault.exportWallets(chainAddrs(req.body.chain, req.body.wallets));
}));

app.get("/api/token/:address", wrap(async (req) => {
  if (isSolana(req.query.chain)) return solanaToken(solAddress(str(req.params.address, "token"), "token"));
  const ctx = getCtx(req.query.chain);
  const token = addr(req.params.address, "token");
  const [info, found] = await Promise.all([getTokenInfo(ctx, token), discoverRoutes(ctx, token)]);
  return { ...info, ...found };
}));

/** In the unit the chain uses: gwei per gas on EVM chains, SOL per transaction on Solana. */
const priority = (b: any) => {
  const fee = num(b.priorityFee ?? 0, "priority fee");
  return { priorityGwei: fee, priorityFee: fee };
};
const trade = (b: any) => ({
  token: chainAddr(b.chain, b.token, "token"),
  routeId: str(b.routeId, "route"),
  wallets: chainAddrs(b.chain, b.wallets),
  slippagePct: num(b.slippagePct, "slippage"),
  ...priority(b),
});
app.post("/api/buy", wrap((req) => {
  const mode = req.body.mode === "percent" ? "percent" : "fixed";
  const params = { ...trade(req.body), mode, amount: str(req.body.amount, "amount") } as const;
  return isSolana(req.body.chain) ? solanaBuy(params) : multiBuy(getCtx(req.body.chain), params);
}));
app.post("/api/sell", wrap((req) => {
  const params = { ...trade(req.body), percent: num(req.body.percent, "percent") };
  return isSolana(req.body.chain) ? solanaSell(params) : multiSell(getCtx(req.body.chain), params);
}));
app.post("/api/distribute", wrap((req) => {
  const { chain } = req.body;
  const params = {
    from: chainAddr(chain, req.body.from, "funding wallet"),
    wallets: chainAddrs(chain, req.body.wallets),
    amountEach: str(req.body.amountEach, "amount"),
    ...priority(req.body),
  };
  return isSolana(chain) ? solanaDistribute(params) : distribute(getCtx(chain), params);
}));
app.post("/api/sweep", wrap((req) => {
  const { chain } = req.body;
  const params = { wallets: chainAddrs(chain, req.body.wallets), to: chainAddr(chain, req.body.to, "destination"), ...priority(req.body) };
  return isSolana(chain) ? solanaSweep(params) : sweep(getCtx(chain), params);
}));

// Moving everything to new wallets, one to one. "prepare" creates and stores the pairs and sends nothing; the move
// itself takes its destinations from the vault, never from the request.
const tokenList = (v: unknown) => {
  if (!Array.isArray(v) || v.length > 20) throw new Error("Enter at most 20 tokens");
  return [...new Set(v.map((t) => addr(t, "token")))];
};
app.post("/api/move/prepare", wrap(async (req) => {
  const ctx = getCtx(req.body.chain);
  const wallets = addrs(req.body.wallets);
  const list = tokenList(req.body.tokens);
  const tokens = await Promise.all(list.map((t) => getTokenInfo(ctx, t))); // rejects non-tokens before any wallet is made
  const owners = wallets.map((w) => getAddress(w));
  const [native, ...held] = await Promise.all([getBalances(ctx, owners), ...list.map((t) => getBalances(ctx, owners, t))]);
  const at = (rows: typeof native, address: string) => rows.find((r) => r.address === address)!;
  const pairs = vault.pairWallets(wallets, String(req.body.prefix ?? "").trim().slice(0, 12) || "New-");
  return {
    tokens: tokens.map(({ address, symbol, decimals }) => ({ address, symbol, decimals })),
    pairs: pairs.map((p) => ({ ...p, native: at(native, p.address).native.toString(), tokens: held.map((rows) => at(rows, p.address).token.toString()) })),
  };
}));
app.post("/api/move", wrap((req) => moveWallets(getCtx(req.body.chain), {
  pairs: vault.getPairs(addrs(req.body.wallets)), tokens: tokenList(req.body.tokens), priorityGwei: priority(req.body).priorityGwei,
})));

app.post("/api/bridge/balances", wrap((req) => sourceBalances(getSource(req.body.source), addrs(req.body.wallets).map((a) => getAddress(a)))));
// Solana has its own wallets, so the dashboard asks which of them should receive. No balances: only labels are shown.
app.get("/api/bridge/recipients", wrap(() => vault.listWallets("solana")));
// One wallet and one transfer per request: the dashboard goes through them in turn and shows each result as it lands.
app.post("/api/bridge", wrap((req) => bridge(getLeg(req.body.from, req.body.to), {
  wallet: addr(req.body.wallet, "wallet"),
  recipient: req.body.recipient == null ? null : str(req.body.recipient, "recipient"),
  amount: req.body.amount === null ? null : str(req.body.amount, "amount"),
  upTo: req.body.upTo === true,
})));

app.listen(PORT, "127.0.0.1", () => {
  console.log(`Murmur running at http://127.0.0.1:${PORT}`);
  for (const c of chainList) console.log(`${c.name} RPC: ${new URL(isSolana(c.key) ? solanaRpcUrl() : getCtx(c.key).rpcUrl).host}`);
});
