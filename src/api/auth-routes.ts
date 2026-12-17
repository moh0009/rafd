import { clearLimit, hitLimit } from "../auth/rate-limit";
import { PBKDF2_ITERATIONS, verifyPassword } from "../auth/password";
import { createSession, destroySession, sessionCookie } from "../auth/session";
import { HttpError, json, readJson, str } from "../http";

// A fixed hash to verify against when the username does not exist, so timing does not reveal valid usernames.
const DUMMY = { hash: `${PBKDF2_ITERATIONS}$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=`, salt: "AAAAAAAAAAAAAAAAAAAAAA==" };

export async function login(req: Request, env: Env): Promise<Response> {
  const body = await readJson(req, 2048);
  const username = str(body, "username", 1, 254).toLowerCase();
  const password = typeof body.password === "string" && body.password.length <= 256 ? body.password : "";

  const ip = req.headers.get("cf-connecting-ip") ?? "local";
  const okUser = await hitLimit(env.DB, `u:${username}`, 5);
  const okIp = await hitLimit(env.DB, `ip:${ip}`, 30);
  if (!okUser || !okIp) throw new HttpError(429, "Too many login attempts. Try again in 15 minutes.");

  const user = await env.DB.prepare("SELECT id, password_hash, salt, active FROM users WHERE username = ?")
    .bind(username)
    .first<{ id: number; password_hash: string; salt: string; active: number }>();
  const ok = await verifyPassword(password, user?.password_hash ?? DUMMY.hash, user?.salt ?? DUMMY.salt);
  if (!user || !ok || !user.active) throw new HttpError(401, "Invalid username or password");

  await clearLimit(env.DB, `u:${username}`);
  return json({ ok: true }, 200, { "set-cookie": await createSession(env.DB, user.id) });
}

export async function logout(req: Request, env: Env): Promise<Response> {
  await destroySession(env.DB, req);
  return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
}
