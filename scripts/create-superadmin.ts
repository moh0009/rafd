// Usage: npm run create-superadmin -- <username> [--remote]
// Reads the password from SUPERADMIN_PASSWORD or prompts for it. Only the PBKDF2 hash reaches D1.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { hashPassword } from "../src/auth/password.ts";

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const username = args.find((a) => !a.startsWith("--"))?.toLowerCase();
if (!username || !/^[a-z0-9._@+-]{3,254}$/.test(username)) {
  console.error("Usage: npm run create-superadmin -- <username> [--remote]");
  process.exit(1);
}

let password = process.env.SUPERADMIN_PASSWORD;
if (!password) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  password = await rl.question("Password (10+ chars, input is visible): ");
  rl.close();
}
if (password.length < 10) {
  console.error("Password must be at least 10 characters.");
  process.exit(1);
}

const { hash, salt } = await hashPassword(password);
// All values are base64, digits or the validated username, so quoting is safe.
const sql = `INSERT INTO users (username, password_hash, salt, role, active, created_at)
VALUES ('${username}', '${hash}', '${salt}', 'superadmin', 1, ${Date.now()})
ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, salt = excluded.salt, role = 'superadmin', active = 1;`;

const dir = mkdtempSync(join(tmpdir(), "superadmin-"));
const file = join(dir, "create.sql");
try {
  writeFileSync(file, sql, { mode: 0o600 });
  execFileSync("npx", ["wrangler", "d1", "execute", "DB", remote ? "--remote" : "--local", "--file", file], { stdio: "inherit" });
  console.log(`Superadmin "${username}" is ready (${remote ? "remote" : "local"} database).`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
