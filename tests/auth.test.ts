import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashPassword, verifyPassword } from "../src/auth/password";
import { call, login, makeUser } from "./helpers";

afterEach(() => vi.restoreAllMocks());

describe("password hashing", () => {
  it("verifies the right password and rejects the wrong one", async () => {
    const { hash, salt } = await hashPassword("s3cret-password", 1000);
    expect(hash.startsWith("1000$")).toBe(true);
    expect(await verifyPassword("s3cret-password", hash, salt)).toBe(true);
    expect(await verifyPassword("wrong-password", hash, salt)).toBe(false);
  });

  it("uses a unique salt per hash", async () => {
    const a = await hashPassword("same", 1000);
    const b = await hashPassword("same", 1000);
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe(b.hash);
  });

  it("rejects malformed stored hashes", async () => {
    expect(await verifyPassword("x", "garbage", "AAAA")).toBe(false);
    expect(await verifyPassword("x", "999999999$AAAA", "AAAA")).toBe(false);
  });
});

describe("login and sessions", () => {
  it("sets an HttpOnly, Secure, SameSite=Strict cookie and stores only a token hash", async () => {
    const u = await makeUser();
    const res = await call("/api/login", { method: "POST", json: { username: u.username, password: u.password } });
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const token = cookie.split(";")[0]!.split("=")[1]!;
    const row = await env.DB.prepare("SELECT id FROM sessions WHERE user_id = ?").bind(u.id).first<{ id: string }>();
    expect(row!.id).not.toBe(token);

    const me = await call("/api/me", { cookie: cookie.split(";")[0] });
    expect(((await me.json()) as { user: { id: number } }).user.id).toBe(u.id);
  });

  it("rejects a wrong password and unknown users with the same 401", async () => {
    const u = await makeUser();
    expect((await call("/api/login", { method: "POST", json: { username: u.username, password: "nope-nope-nope" } })).status).toBe(401);
    expect((await call("/api/login", { method: "POST", json: { username: "ghost@test", password: "nope-nope-nope" } })).status).toBe(401);
  });

  it("rate-limits repeated failures for one username", async () => {
    const u = await makeUser();
    for (let i = 0; i < 5; i++) await call("/api/login", { method: "POST", json: { username: u.username, password: "bad-password" } });
    const res = await call("/api/login", { method: "POST", json: { username: u.username, password: u.password } });
    expect(res.status).toBe(429);
  });

  it("returns 401 without a session and after logout", async () => {
    expect((await call("/api/me")).status).toBe(401);
    const u = await makeUser();
    const cookie = await login(u.username, u.password);
    expect((await call("/api/logout", { method: "POST", cookie })).status).toBe(200);
    expect((await call("/api/me", { cookie })).status).toBe(401);
  });

  it("expired sessions are rejected", async () => {
    const u = await makeUser();
    const cookie = await login(u.username, u.password);
    await env.DB.prepare("UPDATE sessions SET expires_at = 0 WHERE user_id = ?").bind(u.id).run();
    expect((await call("/api/me", { cookie })).status).toBe(401);
  });

  it("deactivated users lose access immediately", async () => {
    const u = await makeUser();
    const cookie = await login(u.username, u.password);
    await env.DB.prepare("UPDATE users SET active = 0 WHERE id = ?").bind(u.id).run();
    expect((await call("/api/me", { cookie })).status).toBe(401);
    expect((await call("/api/login", { method: "POST", json: { username: u.username, password: u.password } })).status).toBe(401);
  });
});

describe("CSRF", () => {
  it("rejects state-changing requests from another origin", async () => {
    const u = await makeUser("superadmin");
    const cookie = await login(u.username, u.password);
    const res = await call("/api/admin/groups", { method: "POST", cookie, headers: { origin: "https://evil.test" }, json: { name: "x", code: "x" } });
    expect(res.status).toBe(403);
  });

  it("rejects non-JSON bodies (form posts)", async () => {
    const u = await makeUser("superadmin");
    const cookie = await login(u.username, u.password);
    const res = await call("/api/admin/groups", {
      method: "POST",
      cookie,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "name=x&code=x",
    });
    expect(res.status).toBe(415);
  });
});
