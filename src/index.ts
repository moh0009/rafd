import * as admin from "./api/admin-routes";
import { login, logout } from "./api/auth-routes";
import * as groups from "./api/group-routes";
import { checkOrigin, requireGroup, requireSuperadmin, requireUser } from "./auth/session";
import { hub } from "./durable/group-hub";
import { HttpError, int, json } from "./http";
import { handleWebhook } from "./telegram/webhook";

export { GroupHub } from "./durable/group-hub";

const GROUP_ROUTE = /^\/api\/groups\/(\d+)(\/.*)?$/;
const ADMIN_ROUTE = /^\/api\/admin\/(users|groups)(?:\/(\d+)(?:\/(active))?)?$/;

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  if (path === "/telegram/webhook" && method === "POST") return handleWebhook(req, env, ctx);
  if (!path.startsWith("/api/")) return new Response("Not found", { status: 404 });

  checkOrigin(req);
  if (path === "/api/login" && method === "POST") return login(req, env);
  if (path === "/api/logout" && method === "POST") return logout(req, env);

  const user = await requireUser(env.DB, req);
  if (path === "/api/me" && method === "GET") return json({ user });
  if (path === "/api/groups" && method === "GET") return groups.myGroups(env, user);

  const g = GROUP_ROUTE.exec(path);
  if (g) {
    const groupId = int(g[1], "group id");
    await requireGroup(env.DB, user, groupId);
    const rest = g[2] ?? "";
    let m: RegExpExecArray | null;
    if (rest === "/ws" && method === "GET") {
      if (req.headers.get("upgrade") !== "websocket") throw new HttpError(426, "Expected WebSocket");
      // Blocks cross-site WebSocket hijacking even if a browser sent the cookie.
      if (req.headers.get("origin") !== url.origin) throw new HttpError(403, "Bad origin");
      const fwd = new Request(req, { headers: new Headers(req.headers) });
      fwd.headers.set("x-user-id", String(user.id));
      return hub(env, groupId).fetch(fwd);
    }
    if (rest === "/students" && method === "GET") return groups.listStudents(env, user, groupId);
    if ((m = /^\/students\/(\d+)\/messages$/.exec(rest))) {
      const tid = int(m[1], "student id");
      if (method === "GET") return groups.listMessages(env, user, groupId, tid, url);
      if (method === "POST") return groups.reply(req, env, user, groupId, tid);
    }
    if ((m = /^\/students\/(\d+)\/upload$/.exec(rest)) && method === "POST") return groups.upload(req, env, user, groupId, int(m[1], "student id"), url);
    if ((m = /^\/students\/(\d+)\/read$/.exec(rest)) && method === "POST") return groups.markRead(env, user, groupId, int(m[1], "student id"));
    if ((m = /^\/media\/(\d+)$/.exec(rest)) && method === "GET") return groups.media(env, groupId, int(m[1], "message id"));
    if (rest === "/members" && method === "POST") {
      requireSuperadmin(user);
      return admin.addMember(req, env, groupId);
    }
    if ((m = /^\/members\/(\d+)$/.exec(rest)) && method === "DELETE") {
      requireSuperadmin(user);
      return admin.removeMember(env, groupId, int(m[1], "user id"));
    }
    throw new HttpError(404, "Not found");
  }

  const a = ADMIN_ROUTE.exec(path);
  if (a) {
    requireSuperadmin(user);
    const [, kind, id, sub] = a;
    if (kind === "users" && !id && method === "GET") return admin.listUsers(env);
    if (kind === "users" && !id && method === "POST") return admin.createUser(req, env);
    if (kind === "users" && id && sub === "active" && method === "POST") return admin.setUserActive(req, env, int(id, "user id"), user.id);
    if (kind === "groups" && !id && method === "GET") return admin.listGroups(env);
    if (kind === "groups" && !id && method === "POST") return admin.createGroup(req, env);
    if (kind === "groups" && id && !sub && method === "PATCH") return admin.updateGroup(req, env, int(id, "group id"));
    if (kind === "groups" && id && !sub && method === "DELETE") return admin.deleteGroup(env, int(id, "group id"));
  }
  throw new HttpError(404, "Not found");
}

export default {
  async fetch(req, env, ctx): Promise<Response> {
    try {
      return await route(req, env, ctx);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      // Message only: never log request bodies (passwords) or URLs that could hold the bot token.
      console.error("unhandled:", (e as Error).message);
      return json({ error: "Internal error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
