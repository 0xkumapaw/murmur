// Encrypted wallet vault. Private keys are stored AES-256-GCM encrypted (scrypt-derived key)
// in data/vault.json and only decrypted into memory after unlock. Keys never leave the server
// process except through the explicit, password-gated export.
import {
  createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, scryptSync, timingSafeEqual,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Hex } from "viem";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";

const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const VAULT_FILE = join(DATA_DIR, "vault.json");
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

/** EVM wallets work on every EVM chain; Solana wallets are separate keys. The address format tells them apart. */
export type Kind = "evm" | "solana";
/** `privateKey` is 0x hex for EVM and base58 (the 64-byte format Phantom uses) for Solana. */
/** `movedTo` is the new wallet that takes over this one's funds (see pairWallets). */
type Entry = { address: string; label: string; privateKey: string; movedTo?: string };
type VaultFile = { v: 1; salt: string; iv: string; tag: string; data: string };

let entries: Entry[] | null = null;
let key: Buffer | null = null;
let salt: Buffer | null = null;

const deriveKey = (password: string, s: Buffer) => scryptSync(password, s, 32, SCRYPT);

function persist() {
  if (!entries || !key || !salt) throw new Error("Vault is locked");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(entries), "utf8"), cipher.final()]);
  const file: VaultFile = {
    v: 1,
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    data: data.toString("hex"),
  };
  mkdirSync(DATA_DIR, { recursive: true });
  const tmp = VAULT_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(file));
  renameSync(tmp, VAULT_FILE); // atomic replace so a crash can't corrupt the vault
}

export const vaultExists = () => existsSync(VAULT_FILE);
export const isUnlocked = () => entries !== null;

export function createVault(password: string) {
  if (vaultExists()) throw new Error("Vault already exists");
  if (password.length < 8) throw new Error("Password must be at least 8 characters");
  salt = randomBytes(16);
  key = deriveKey(password, salt);
  entries = [];
  persist();
}

export function unlock(password: string) {
  if (!vaultExists()) throw new Error("No vault yet - create one first");
  const file = JSON.parse(readFileSync(VAULT_FILE, "utf8")) as VaultFile;
  const s = Buffer.from(file.salt, "hex");
  const k = deriveKey(password, s);
  try {
    const decipher = createDecipheriv("aes-256-gcm", k, Buffer.from(file.iv, "hex"));
    decipher.setAuthTag(Buffer.from(file.tag, "hex"));
    const plain = Buffer.concat([decipher.update(Buffer.from(file.data, "hex")), decipher.final()]);
    entries = JSON.parse(plain.toString("utf8"));
  } catch {
    throw new Error("Wrong password");
  }
  key = k;
  salt = s;
}

export function lock() {
  entries = null;
  key = null;
  salt = null;
}

export function checkPassword(password: string): boolean {
  if (!key || !salt) return false;
  return timingSafeEqual(deriveKey(password, salt), key);
}

function need(): Entry[] {
  if (!entries) throw new Error("Vault is locked");
  return entries;
}

const kindOf = (address: string): Kind => (address.startsWith("0x") ? "evm" : "solana");
/** EVM addresses ignore case, Solana addresses don't. */
const norm = (address: string) => (kindOf(address) === "evm" ? address.toLowerCase() : address);
const ofKind = (kind: Kind) => need().filter((e) => kindOf(e.address) === kind);

export const listWallets = (kind: Kind) => ofKind(kind).map(({ address, label }) => ({ address, label }));

const fromJwk = (part: string | undefined) => Buffer.from(part!, "base64url");
function newSolanaEntry() {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return { address: getBase58Decoder().decode(fromJwk(jwk.x)), privateKey: getBase58Decoder().decode(Buffer.concat([fromJwk(jwk.d), fromJwk(jwk.x)])) };
}

export function generateWallets(kind: Kind, count: number, prefix: string) {
  const list = need();
  if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error("Count must be 1-100");
  const start = ofKind(kind).length;
  for (let i = 1; i <= count; i++) {
    const label = `${prefix || "W"}${start + i}`;
    if (kind === "solana") {
      list.push({ label, ...newSolanaEntry() });
      continue;
    }
    const privateKey = generatePrivateKey();
    list.push({ address: privateKeyToAccount(privateKey).address, label, privateKey });
  }
  persist();
}

export type Pair = { address: string; label: string; to: string; toLabel: string };

function selectedEntries(addresses: string[]): Entry[] {
  const list = ofKind("evm");
  return [...new Set(addresses.map(norm))].map((a) => {
    const e = list.find((x) => norm(x.address) === a);
    if (!e) throw new Error(`Wallet ${a} is not in the vault`);
    return e;
  });
}

/** Each wallet with the new wallet it moves to. Throws unless every one has a new wallet whose key is in the vault. */
export function getPairs(addresses: string[]): Pair[] {
  const list = ofKind("evm");
  return selectedEntries(addresses).map((e) => {
    const target = list.find((x) => x.address === e.movedTo);
    if (!target) throw new Error(`${e.label} has no new wallet yet`);
    return { address: e.address, label: e.label, to: target.address, toLabel: target.label };
  });
}

/**
 * Give every wallet its own new wallet, one to one. The pairing is stored in the vault: a wallet that already has a
 * new one keeps it, so repeating a move that failed halfway never splits funds over two new wallets.
 */
export function pairWallets(addresses: string[], prefix: string): Pair[] {
  const chosen = selectedEntries(addresses);
  if (!chosen.length) throw new Error("Select at least one wallet");
  for (const e of chosen) {
    const target = chosen.find((x) => x.address === e.movedTo);
    if (target) throw new Error(`${target.label} is the new wallet of ${e.label}. Select only the old wallets`);
  }
  const before = need();
  const next = before.map((e) => ({ ...e }));
  for (const { address } of chosen) {
    const e = next.find((x) => x.address === address)!;
    if (next.some((x) => x.address === e.movedTo)) continue;
    const privateKey = generatePrivateKey();
    e.movedTo = privateKeyToAccount(privateKey).address;
    next.push({ address: e.movedTo, label: prefix + e.label.slice(-(24 - prefix.length)), privateKey });
  }
  entries = next;
  try {
    persist();
  } catch (e) {
    entries = before; // never offer a wallet whose key is not safely on disk
    throw e;
  }
  return getPairs(addresses);
}

/** Accepts the two formats Solana wallets export: base58, or the JSON byte array of a keypair file. */
export function importSolanaWallets(text: string) {
  const list = need();
  const keys: Buffer[] = [];
  const rest = text.replace(/\[[\d\s,]*\]/g, (array) => {
    const bytes: number[] = JSON.parse(array);
    if (bytes.some((b) => b > 255)) throw new Error("Invalid Solana private key");
    keys.push(Buffer.from(bytes));
    return " ";
  });
  for (const k of rest.split(/[\s,;]+/).filter(Boolean)) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(k)) throw new Error("Invalid Solana private key (expected base58 or a [1,2,…] byte array)");
    keys.push(Buffer.from(getBase58Encoder().encode(k)));
  }
  const found = keys.map((secret) => {
    if (secret.length !== 64) throw new Error("Invalid Solana private key (expected 64 bytes)");
    // The second half is the public key; check it against the first so a damaged key is never stored.
    const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), secret.subarray(0, 32)]);
    const publicKey = fromJwk(createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({ format: "jwk" }).x);
    if (!publicKey.equals(secret.subarray(32))) throw new Error("Invalid Solana private key (its two halves don't match)");
    return { address: getBase58Decoder().decode(publicKey), privateKey: getBase58Decoder().decode(secret) };
  });
  let added = 0;
  for (const wallet of found) {
    if (list.some((e) => e.address === wallet.address)) continue;
    list.push({ ...wallet, label: `I${ofKind("solana").length + 1}` });
    added++;
  }
  persist();
  return added;
}

export function importWallets(keys: string[]) {
  const list = need();
  let added = 0;
  for (const raw of keys) {
    const k = raw.trim();
    if (!k) continue;
    const privateKey = (k.startsWith("0x") ? k : `0x${k}`) as Hex;
    if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error("Invalid private key (expected 64 hex chars)");
    const address = privateKeyToAccount(privateKey).address;
    if (list.some((e) => e.address === address)) continue;
    list.push({ address, label: `I${ofKind("evm").length + 1}`, privateKey });
    added++;
  }
  persist();
  return added;
}

export function removeWallets(addresses: string[]) {
  const set = new Set(addresses.map(norm));
  entries = need().filter((e) => !set.has(norm(e.address)));
  persist();
}

export function renameWallet(address: string, label: string) {
  const e = need().find((x) => norm(x.address) === norm(address));
  if (!e) throw new Error("Unknown wallet");
  e.label = label.slice(0, 24);
  persist();
}

export function exportWallets(addresses: string[]) {
  const set = new Set(addresses.map(norm));
  return need().filter((e) => set.has(norm(e.address)));
}

export function getAccount(address: string): PrivateKeyAccount {
  const e = ofKind("evm").find((x) => norm(x.address) === norm(address));
  if (!e) throw new Error(`Wallet ${address} is not in the vault`);
  return privateKeyToAccount(e.privateKey as Hex);
}

export function getSolanaSecret(address: string): string {
  const e = ofKind("solana").find((x) => x.address === address);
  if (!e) throw new Error(`Wallet ${address} is not in the vault`);
  return e.privateKey;
}
