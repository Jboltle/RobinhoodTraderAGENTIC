import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The only folder sure to be gitignored, whatever directory a script runs from. */
const OUTPUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "out");
const OWNER_ONLY = 0o600;

export function writeCapture(fileName, content) {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const path = join(OUTPUT_DIR, fileName);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content, null, 2), { mode: OWNER_ONLY });
  // `mode` above does not apply to a file that already exists.
  chmodSync(path, OWNER_ONLY);
  return path;
}
