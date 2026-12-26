import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PRODUCTION_API = "https://book-api.trnq.eu";

/** The API address is fixed; only a loopback one may replace it, for tests. */
export function resolveApiUrl(override: string | undefined): string {
  if (!override) return PRODUCTION_API;
  const url = new URL(override);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("EBLIOTEQUE_API_URL may only point to http://localhost");
  }
  return url.origin;
}

const configDir =
  process.env.EBLIOTEQUE_CONFIG_DIR || path.join(os.homedir(), ".config", "eblioteque-mcp");

/** Reads a secret, or undefined if absent. Refuses files others can read. */
export function readSecret(name: "token" | "google-books-key"): string | undefined {
  const file = path.join(configDir, name);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.mode & 0o077) {
    throw new Error(`${file} is readable by other users: run chmod 600 on it`);
  }
  return fs.readFileSync(file, "utf8").trim() || undefined;
}
