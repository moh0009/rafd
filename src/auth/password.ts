// No imports: scripts/create-superadmin.ts runs this file directly under Node.

// Measured with `npm run bench-pbkdf2`; see README "Password hashing". Keeps login well under the 10 ms free-plan CPU limit.
export const PBKDF2_ITERATIONS = 10_000;

const enc = new TextEncoder();

export function toB64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

/** Returns password_hash ("<iterations>$<base64>") and salt (base64), the two users columns. */
export async function hashPassword(password: string, iterations = PBKDF2_ITERATIONS): Promise<{ hash: string; salt: string }> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const dk = await derive(password, salt, iterations);
  return { hash: `${iterations}$${toB64(dk)}`, salt: toB64(salt) };
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export async function verifyPassword(password: string, stored: string, salt: string): Promise<boolean> {
  const [iterStr, hashB64] = stored.split("$");
  const iterations = Number(iterStr);
  if (!hashB64 || !Number.isInteger(iterations) || iterations < 1 || iterations > 100_000) return false;
  const dk = await derive(password, fromB64(salt), iterations);
  return constantTimeEqual(dk, fromB64(hashB64));
}
