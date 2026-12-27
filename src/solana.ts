// Solana, read side: RPC, token info, balances, and quotes from the Jupiter aggregator.
// Solana shares nothing with the EVM chains (other keys, addresses and transactions), so it lives in its own modules.
import {
  address, getAddressEncoder, getBase58Decoder, getProgramDerivedAddress, isAddress as isSolAddress, type Address,
} from "@solana/kit";
import { readSavedRpc, saveRpc } from "./settings.js";
import { laneFor, type Lane } from "./rpc.js";

const LAMPORTS_DECIMALS = 9;
const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const PUBLIC_RPC_RPS = 4; // the public RPC allows 40 calls of one method per 10 seconds

export const SOLANA = {
  key: "solana", name: "Solana", symbol: "SOL", decimals: LAMPORTS_DECIMALS, explorer: "https://solscan.io",
  defaultRpc: process.env.SOLANA_RPC_URL || PUBLIC_RPC,
};
export const JUPITER_ROUTE = "jupiter";

export const SYSTEM = address("11111111111111111111111111111111");
export const TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022 = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const WSOL = address("So11111111111111111111111111111111111111112");

export function solAddress(v: string, name: string): Address {
  if (!isSolAddress(v)) throw new Error(`Invalid ${name} address`);
  return v;
}

// ---------- RPC ----------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let rpcUrl = readSavedRpc(SOLANA.key) || SOLANA.defaultRpc;
export const solanaRpcUrl = () => rpcUrl;

/** One paced JSON-RPC call. Every method used here is safe to repeat, including resending the same signed transaction. */
export async function rpc<T = any>(method: string, params: unknown[] = [], url = rpcUrl): Promise<T> {
  const lane = laneFor(url, url === PUBLIC_RPC ? PUBLIC_RPC_RPS : undefined);
  const priority = method === "sendTransaction" ? 0 : method === "getSignatureStatuses" || method === "getBlockHeight" ? 2 : 1;
  for (let limited = 0, failed = 0; ; ) {
    await lane.slot(priority);
    let res: Response;
    let body: any;
    try {
      res = await fetch(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000),
      });
      body = await res.json().catch(() => null);
    } catch {
      if (failed++ < 2) { await sleep(200 * failed); continue; }
      throw new Error("Solana RPC could not be reached");
    }
    if ((res.status === 429 || body?.error?.code === 429) && limited++ < 8) { lane.pause(Math.min(500 * 2 ** (limited - 1), 5000)); continue; }
    if (res.status >= 500 && failed++ < 2) { await sleep(200 * failed); continue; }
    if (body?.error) throw new Error(`Solana RPC: ${body.error.message ?? "request failed"}`);
    if (!res.ok || !body || !("result" in body)) throw new Error(`Solana RPC request failed (HTTP ${res.status})`);
    return body.result;
  }
}

export async function setSolanaRpc(url: string) {
  const next = url.trim() || SOLANA.defaultRpc;
  if (!/^https?:\/\//.test(next)) throw new Error("RPC URL must start with http:// or https://");
  if ((await rpc<string>("getGenesisHash", [], next)) !== MAINNET_GENESIS) throw new Error("That RPC is not Solana mainnet");
  saveRpc(SOLANA.key, url.trim());
  rpcUrl = next;
}

export async function solanaStatus() {
  return { block: String(await rpc<number>("getBlockHeight", [{ commitment: "confirmed" }])), rpc: new URL(rpcUrl).host };
}

/** getMultipleAccounts for any number of addresses. A failed call throws; it never looks like an empty account. */
export async function getAccounts(addresses: string[], encoding: "base64" | "jsonParsed"): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const { value } = await rpc("getMultipleAccounts", [addresses.slice(i, i + 100), { encoding, commitment: "confirmed" }]);
    out.push(...value);
  }
  return out;
}

// ---------- tokens and balances ----------

type Mint = { program: Address; decimals: number; supply: string; warnings: string[] };
const tokenPrograms = new Map<string, Address>(); // the program that owns a mint never changes

const RISKY_EXTENSIONS: Record<string, string> = {
  permanentDelegate: "the token's issuer can move or burn your tokens",
  transferHook: "transfers run custom code that can block selling",
  nonTransferable: "the token cannot be transferred",
  pausableConfig: "the token's issuer can pause transfers",
};

async function getMint(mint: Address): Promise<Mint> {
  const [account] = await getAccounts([mint], "jsonParsed");
  const parsed = account?.data?.parsed;
  if (parsed?.type !== "mint" || (account.owner !== TOKEN && account.owner !== TOKEN_2022)) throw new Error("Not a token mint address on Solana");
  tokenPrograms.set(mint, account.owner);
  const { info } = parsed;
  const warnings: string[] = [];
  if (info.freezeAuthority) warnings.push("the token's issuer can freeze your tokens");
  for (const { extension, state } of info.extensions ?? []) {
    if (extension === "transferHook" && !state?.programId) continue;
    if (extension === "permanentDelegate" && !state?.delegate) continue;
    if (RISKY_EXTENSIONS[extension]) warnings.push(RISKY_EXTENSIONS[extension]);
    if (extension === "defaultAccountState" && state?.accountState === "frozen") warnings.push("new token accounts start frozen");
    const bps = extension === "transferFeeConfig" ? state?.newerTransferFee?.transferFeeBasisPoints : 0;
    if (bps > 0) warnings.push(`the token takes ${bps / 100}% of every transfer`);
  }
  return { program: account.owner, decimals: info.decimals, supply: info.supply, warnings };
}

export async function tokenProgramOf(mint: Address): Promise<Address> {
  return tokenPrograms.get(mint) ?? (await getMint(mint)).program;
}

/** The standard token account of a wallet, which is the only one Jupiter pays into and sells from. */
export async function ataOf(owner: Address, mint: Address, program: Address): Promise<Address> {
  const enc = getAddressEncoder();
  const [ata] = await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [enc.encode(owner), enc.encode(program), enc.encode(mint)] });
  return ata;
}

export async function solanaBalances(wallets: Address[], mint?: Address) {
  const program = mint && (await tokenProgramOf(mint));
  const atas = mint && program ? await Promise.all(wallets.map((w) => ataOf(w, mint, program))) : [];
  const accounts = await getAccounts([...wallets, ...atas], "jsonParsed");
  return wallets.map((wallet, i) => ({
    address: wallet,
    native: BigInt(accounts[i]?.lamports ?? 0),
    token: BigInt(accounts[wallets.length + i]?.data?.parsed?.info?.tokenAmount?.amount ?? 0),
  }));
}

// ---------- Jupiter ----------

const JUPITER_API = "https://api.jup.ag";
const JUPITER_KEY = process.env.JUPITER_API_KEY;
const envRps = Number(process.env.JUPITER_MAX_RPS);
/** Jupiter allows 0.5 requests per second without a key and 1 with a free one; raise JUPITER_MAX_RPS on a paid plan. */
const jupiterLane: Lane = laneFor(JUPITER_API, envRps > 0 ? envRps : JUPITER_KEY ? 1 : 0.5);

async function jupiter(path: string): Promise<any> {
  for (let limited = 0; ; ) {
    await jupiterLane.slot(1);
    const res = await fetch(JUPITER_API + path, { headers: JUPITER_KEY ? { "x-api-key": JUPITER_KEY } : {}, signal: AbortSignal.timeout(20_000) })
      .catch(() => { throw new Error("Jupiter could not be reached"); });
    if (res.status === 429 && limited++ < 5) { jupiterLane.pause(5000); continue; }
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data) throw new Error(`Jupiter: ${data?.error ?? data?.message ?? `request failed (${res.status})`}`);
    return data;
  }
}

/** Best-route quote plus the instructions to execute it. Untrusted: check them with checkBuild() before signing. */
export const jupiterBuild = (taker: Address, input: Address, output: Address, amount: bigint, slippageBps: bigint) =>
  // maxBytes leaves room for the compute limit instruction added here (a transaction may be 1232 bytes)
  jupiter(`/swap/v2/build?${new URLSearchParams({ inputMint: input, outputMint: output, amount: `${amount}`, slippageBps: `${slippageBps}`, taker, maxBytes: "1200" })}`);

/** Token details and a 0.01 SOL probe quote, in the shape the dashboard expects from every chain. */
export async function solanaToken(mint: Address) {
  if (mint === WSOL) throw new Error("That is SOL itself. Enter the token you want to trade");
  const info = await getMint(mint);
  const [found, probe] = await Promise.all([
    jupiter(`/tokens/v2/search?query=${mint}`).then((r) => r.find((t: any) => t.id === mint), () => null), // names are cosmetic
    jupiterBuild(SYSTEM, WSOL, mint, 10_000_000n, 100n).catch((e: Error) => e),
  ]);
  const failed = probe instanceof Error;
  const noRoute = failed && /not tradable|no route|could not find/i.test(probe.message);
  const warnings = [...info.warnings];
  if (typeof found?.liquidity === "number" && found.liquidity < 1000) warnings.push(`pools hold only about $${Math.round(found.liquidity)}`);
  const dexes = failed ? "" : [...new Set<string>(probe.routePlan.map((r: any) => String(r.swapInfo.label)))].join(" + ");
  return {
    address: mint, name: found?.name ?? "?", symbol: found?.symbol ?? `${mint.slice(0, 4)}…`, decimals: info.decimals, totalSupply: info.supply,
    routes: noRoute ? [] : [{
      id: JUPITER_ROUTE, label: `Jupiter best route${dexes ? ` · now ${dexes}` : ""}`,
      probeOut: failed ? null : String(probe.outAmount), warn: warnings.join("; ") || undefined,
    }],
    note: failed && !noRoute ? `${probe.message}. Load the token again to retry.` : undefined,
  };
}

// ---------- address lookup tables ----------

const tables = new Map<string, Address[]>();
/** Read from the chain rather than from Jupiter's reply, so the accounts that were checked are the ones that get used. */
export async function lookupTables(listed: Record<string, unknown[]>): Promise<Record<Address, Address[]>> {
  const keys = Object.keys(listed);
  const missing = keys.filter((k) => (tables.get(k)?.length ?? 0) < listed[k].length); // tables only ever grow
  const accounts = missing.length ? await getAccounts(missing, "base64") : [];
  missing.forEach((k, i) => {
    if (!accounts[i]) throw new Error("Lookup table not found - try again");
    const data = Buffer.from(accounts[i].data[0], "base64").subarray(56); // 56-byte header, then 32 bytes per address
    tables.set(k, Array.from({ length: Math.floor(data.length / 32) }, (_, n) => address(getBase58Decoder().decode(data.subarray(n * 32, n * 32 + 32)))));
  });
  return Object.fromEntries(keys.map((k) => [k, tables.get(k)!]));
}
