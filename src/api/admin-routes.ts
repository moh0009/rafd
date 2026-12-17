// Superadmin-only routes. The router calls requireSuperadmin before any of these.
import { hashPassword } from "../auth/password";
import { hub } from "../durable/group-hub";
import { HttpError, int, json, readJson, str } from "../http";
import { GROUP_CODE_RE } from "../telegram/parse";

const USERNAME_RE = /^[A-Za-z0-9._@+-]+$/;

export async function listUsers(env: Env): Promise<Response> {
  const { results: users } = await env.DB.prepare("SELECT id, username, role, active, created_at FROM users ORDER BY username").all();
  const { results: members } = await env.DB.prepare("SELECT user_id, group_id FROM group_members").all();
  return json({ users, members });
}

export async function createUser(req: Request, env: Env): Promise<Response> {
  const body = await readJson(req);
  const username = str(body, "username", 3, 254, USERNAME_RE).toLowerCase();
  const password = str(body, "password", 10, 256);
  const role = body.role === "superadmin" ? "superadmin" : "admin";
  const { hash, salt } = await hashPassword(password);
  const row = await env.DB.prepare(
    "INSERT INTO users (username, password_hash, salt, role, active, created_at) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(username) DO NOTHING RETURNING id",
  )
    .bind(username, hash, salt, role, Date.now())
    .first<{ id: number }>();
  if (!row) throw new HttpError(409, "Username already exists");
  return json({ id: row.id }, 201);
}

export async function setUserActive(req: Request, env: Env, userId: number, selfId: number): Promise<Response> {
  const body = await readJson(req);
  if (typeof body.active !== "boolean") throw new HttpError(400, "active must be a boolean");
  if (userId === selfId && !body.active) throw new HttpError(400, "You cannot deactivate yourself");
  const res = await env.DB.prepare("UPDATE users SET active = ? WHERE id = ?").bind(body.active ? 1 : 0, userId).run();
  if (!res.meta.changes) throw new HttpError(404, "User not found");
  if (!body.active) {
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
    const { results } = await env.DB.prepare("SELECT group_id FROM group_members WHERE user_id = ?").bind(userId).all<{ group_id: number }>();
    // One subrequest per group; fine for the handful of groups an admin has (limit is 50).
    await Promise.all(results.map((r) => hub(env, r.group_id).kick(userId)));
  }
  return json({ ok: true });
}

export async function listGroups(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare("SELECT id, name, code, created_at FROM groups ORDER BY name").all();
  return json({ groups: results });
}

export async function createGroup(req: Request, env: Env): Promise<Response> {
  const body = await readJson(req);
  const name = str(body, "name", 1, 100);
  const code = str(body, "code", 1, 64, GROUP_CODE_RE);
  const row = await env.DB.prepare("INSERT INTO groups (name, code, created_at) VALUES (?, ?, ?) ON CONFLICT(code) DO NOTHING RETURNING id")
    .bind(name, code, Date.now())
    .first<{ id: number }>();
  if (!row) throw new HttpError(409, "Group code already exists");
  return json({ id: row.id }, 201);
}

export async function addMember(req: Request, env: Env, groupId: number): Promise<Response> {
  const userId = int((await readJson(req)).user_id, "user_id");
  const [user, group] = await env.DB.batch([
    env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(userId),
    env.DB.prepare("SELECT 1 FROM groups WHERE id = ?").bind(groupId),
  ]);
  if (!user?.results.length || !group?.results.length) throw new HttpError(404, "User or group not found");
  await env.DB.prepare("INSERT OR IGNORE INTO group_members (user_id, group_id) VALUES (?, ?)").bind(userId, groupId).run();
  return json({ ok: true });
}

export async function removeMember(env: Env, groupId: number, userId: number): Promise<Response> {
  await env.DB.prepare("DELETE FROM group_members WHERE user_id = ? AND group_id = ?").bind(userId, groupId).run();
  await hub(env, groupId).kick(userId);
  return json({ ok: true });
}

export async function updateGroup(req: Request, env: Env, groupId: number): Promise<Response> {
  const body = await readJson(req);
  const name = body.name === undefined ? null : str(body, "name", 1, 100);
  const code = body.code === undefined ? null : str(body, "code", 1, 64, GROUP_CODE_RE);
  if (name === null && code === null) throw new HttpError(400, "Nothing to update");
  // Changing the code invalidates old deep links; students who already joined keep their membership.
  const taken = code ? await env.DB.prepare("SELECT 1 FROM groups WHERE code = ? AND id != ?").bind(code, groupId).first() : null;
  if (taken) throw new HttpError(409, "Group code already exists");
  const res = await env.DB.prepare("UPDATE groups SET name = COALESCE(?, name), code = COALESCE(?, code) WHERE id = ?").bind(name, code, groupId).run();
  if (!res.meta.changes) throw new HttpError(404, "Group not found");
  return json({ ok: true });
}

/** Deletes the group and, through ON DELETE CASCADE, its messages, memberships and read markers. */
export async function deleteGroup(env: Env, groupId: number): Promise<Response> {
  const res = await env.DB.prepare("DELETE FROM groups WHERE id = ?").bind(groupId).run();
  if (!res.meta.changes) throw new HttpError(404, "Group not found");
  await hub(env, groupId).kickAll();
  return json({ ok: true });
}
