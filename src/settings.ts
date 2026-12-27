// RPC endpoints chosen in the dashboard, saved per chain in data/settings.json.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SETTINGS_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "settings.json");

function savedRpcs(): Record<string, string | undefined> {
  try {
    const s = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
    return s.rpcUrls ?? { elysium: s.rpcUrl }; // `rpcUrl` is the format from when only Elysium was supported
  } catch {
    return {};
  }
}
export const readSavedRpc = (chain: string) => savedRpcs()[chain];
export function saveRpc(chain: string, url: string) {
  mkdirSync(dirname(SETTINGS_FILE), { recursive: true });
  writeFileSync(SETTINGS_FILE, JSON.stringify({ rpcUrls: { ...savedRpcs(), [chain]: url } }));
}
