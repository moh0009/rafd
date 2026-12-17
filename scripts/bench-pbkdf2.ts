// Measures PBKDF2-SHA256 cost per iteration count on this machine (Node's WebCrypto).
// Cloudflare's edge CPUs are comparable server cores; keep the chosen value with large headroom under 10 ms.
import { hashPassword, verifyPassword } from "../src/auth/password.ts";

for (const iterations of [5_000, 10_000, 20_000, 50_000, 100_000]) {
  const { hash, salt } = await hashPassword("benchmark-password", iterations);
  const runs = 20;
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) await verifyPassword("benchmark-password", hash, salt);
  console.log(`${String(iterations).padStart(7)} iterations: ${((performance.now() - t0) / runs).toFixed(2)} ms per verify`);
}
