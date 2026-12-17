import { HttpError } from "../http";
import { toB64 } from "./password";

export const SESSION_COOKIE = "__Host-session";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

export interface SessionUser {
  id: number;
  username: string;
  role: "superadmin" | "admin";
}

function b64url(bytes: Uint8Array): string {
  return toB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(token: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

export function sessionCookie(token: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;
}

export async function createSession(db: D1Database, userId: number): Promise<string> {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await db.batch([
    // Opportunistic cleanup of this user's expired sessions keeps the table small without a cron.
    db.prepare("DELETE FROM sessions WHERE user_id = ? AND expires_at < ?").bind(userId, now),
    db.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").bind(await sha256(token), userId, now + SESSION_TTL_MS),
  ]);
  return sessionCookie(token, SESSION_TTL_MS / 1000);
}

function readToken(req: Request): string | null {
  const cookie = req.headers.get("cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [k, v] = part.trim().split("=");
    if (k === SESSION_COOKIE && v && /^[A-Za-z0-9_-]{43}$/.test(v)) return v;
  }
  return null;
}

export async function destroySession(db: D1Database, req: Request): Promise<void> {
  const token = readToken(req);
  if (token) await db.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256(token)).run();
}

export async function getSessionUser(db: D1Database, req: Request): Promise<SessionUser | null> {
  const token = readToken(req);
  if (!token) return null;
  return db
    .prepare(
      `SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = ? AND s.expires_at > ? AND u.active = 1`,
    )
    .bind(await sha256(token), Date.now())
    .first<SessionUser>();
}

export async function requireUser(db: D1Database, req: Request): Promise<SessionUser> {
  const user = await getSessionUser(db, req);
  if (!user) throw new HttpError(401, "Not logged in");
  return user;
}

export function requireSuperadmin(user: SessionUser): void {
  if (user.role !== "superadmin") throw new HttpError(403, "Superadmin only");
}

/** The single place that decides whether a user may touch a group. Every group-scoped route calls it. */
export async function requireGroup(db: D1Database, user: SessionUser, groupId: number): Promise<void> {
  if (user.role === "superadmin") {
    const g = await db.prepare("SELECT 1 FROM groups WHERE id = ?").bind(groupId).first();
    if (!g) throw new HttpError(404, "Group not found");
    return;
  }
  const m = await db.prepare("SELECT 1 FROM group_members WHERE user_id = ? AND group_id = ?").bind(user.id, groupId).first();
  if (!m) throw new HttpError(403, "Not a member of this group");
}

/** CSRF: SameSite=Strict cookie plus an exact Origin match on every state-changing request. */
export function checkOrigin(req: Request): void {
  if (req.method === "GET" || req.method === "HEAD") return;
  if (req.headers.get("origin") !== new URL(req.url).origin) throw new HttpError(403, "Bad origin");
}
