import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addMember, addStudent, call, login, makeGroup, makeUser, mockTelegram } from "./helpers";

afterEach(() => vi.restoreAllMocks());

describe("group isolation", () => {
  let cookieA: string;
  let groupA: { id: number };
  let groupB: { id: number };
  let msgB: number;

  beforeEach(async () => {
    mockTelegram();
    const a = await makeUser();
    groupA = await makeGroup();
    groupB = await makeGroup();
    await addMember(a.id, groupA.id);
    await addStudent(111, groupA.id);
    await addStudent(222, groupB.id);
    const row = await env.DB.prepare(
      "INSERT INTO messages (group_id, telegram_id, direction, text, media_type, file_id, file_unique_id, created_at) VALUES (?, 222, 'in', 'secret', 'photo', 'F', 'U', 1) RETURNING id",
    )
      .bind(groupB.id)
      .first<{ id: number }>();
    msgB = row!.id;
    cookieA = await login(a.username, a.password);
  });

  it("lists only assigned groups", async () => {
    const { groups } = (await (await call("/api/groups", { cookie: cookieA })).json()) as { groups: { id: number }[] };
    expect(groups.map((g) => g.id)).toEqual([groupA.id]);
  });

  it("allows the admin's own group", async () => {
    expect((await call(`/api/groups/${groupA.id}/students`, { cookie: cookieA })).status).toBe(200);
    expect((await call(`/api/groups/${groupA.id}/students/111/messages`, { cookie: cookieA })).status).toBe(200);
  });

  it("returns 403 for every route of another group", async () => {
    const b = groupB.id;
    const attempts: [string, RequestInit & { json?: unknown }][] = [
      [`/api/groups/${b}/students`, {}],
      [`/api/groups/${b}/students/222/messages`, {}],
      [`/api/groups/${b}/students/222/messages`, { method: "POST", json: { text: "hi" } }],
      [`/api/groups/${b}/students/222/read`, { method: "POST" }],
      [`/api/groups/${b}/students/222/upload?type=photo`, { method: "POST", body: "x", headers: { "content-length": "1" } }],
      [`/api/groups/${b}/media/${msgB}`, {}],
      [`/api/groups/${b}/ws`, { headers: { upgrade: "websocket", origin: "https://dash.test" } }],
    ];
    for (const [path, init] of attempts) {
      const res = await call(path, { ...init, cookie: cookieA });
      expect(res.status, path).toBe(403);
      expect(await res.text()).not.toContain("secret");
    }
  });

  it("cannot reach another group's message through its own group id", async () => {
    // Message msgB belongs to group B; asking for it under group A must not find it.
    expect((await call(`/api/groups/${groupA.id}/media/${msgB}`, { cookie: cookieA })).status).toBe(404);
    const res = await call(`/api/groups/${groupA.id}/students/222/messages`, { cookie: cookieA });
    expect(((await res.json()) as { messages: unknown[] }).messages).toEqual([]);
    const reply = await call(`/api/groups/${groupA.id}/students/222/messages`, { method: "POST", cookie: cookieA, json: { text: "hi" } });
    expect(reply.status).toBe(404);
  });

  it("superadmin can see every group", async () => {
    const s = await makeUser("superadmin");
    const cookie = await login(s.username, s.password);
    const { groups } = (await (await call("/api/groups", { cookie })).json()) as { groups: { id: number }[] };
    expect(groups.map((g) => g.id)).toEqual(expect.arrayContaining([groupA.id, groupB.id]));
    expect((await call(`/api/groups/${groupB.id}/students/222/messages`, { cookie })).status).toBe(200);
  });
});

describe("superadmin-only actions", () => {
  it("returns 403 to admins and succeeds for superadmin", async () => {
    mockTelegram();
    const admin = await makeUser();
    const target = await makeUser();
    const group = await makeGroup();
    await addMember(admin.id, group.id);
    const adminCookie = await login(admin.username, admin.password);

    const actions: [string, RequestInit & { json?: unknown }][] = [
      ["/api/admin/users", {}],
      ["/api/admin/users", { method: "POST", json: { username: "newbie@test", password: "long-enough-pw" } }],
      [`/api/admin/users/${target.id}/active`, { method: "POST", json: { active: false } }],
      ["/api/admin/groups", {}],
      ["/api/admin/groups", { method: "POST", json: { name: "N", code: "newcode" } }],
      [`/api/groups/${group.id}/members`, { method: "POST", json: { user_id: target.id } }],
      [`/api/groups/${group.id}/members/${admin.id}`, { method: "DELETE" }],
      [`/api/admin/groups/${group.id}`, { method: "PATCH", json: { name: "Hacked" } }],
      [`/api/admin/groups/${group.id}`, { method: "DELETE" }],
    ];
    for (const [path, init] of actions) {
      expect((await call(path, { ...init, cookie: adminCookie })).status, `${init.method ?? "GET"} ${path}`).toBe(403);
    }

    const s = await makeUser("superadmin");
    const cookie = await login(s.username, s.password);
    expect((await call("/api/admin/users", { method: "POST", cookie, json: { username: "newbie@test", password: "long-enough-pw" } })).status).toBe(201);
    expect((await call("/api/admin/users", { method: "POST", cookie, json: { username: "newbie@test", password: "long-enough-pw" } })).status).toBe(409);
    expect((await call("/api/admin/groups", { method: "POST", cookie, json: { name: "N", code: "newcode" } })).status).toBe(201);
    expect((await call("/api/admin/groups", { method: "POST", cookie, json: { name: "N", code: "bad code!" } })).status).toBe(400);
    expect((await call(`/api/groups/${group.id}/members`, { method: "POST", cookie, json: { user_id: target.id } })).status).toBe(200);
    expect((await call(`/api/groups/${group.id}/members/${target.id}`, { method: "DELETE", cookie })).status).toBe(200);
    expect((await call(`/api/admin/users/${target.id}/active`, { method: "POST", cookie, json: { active: false } })).status).toBe(200);
    expect((await call(`/api/admin/users/${s.id}/active`, { method: "POST", cookie, json: { active: false } })).status).toBe(400);
  });

  it("removing an admin from a group revokes access", async () => {
    mockTelegram();
    const admin = await makeUser();
    const group = await makeGroup();
    await addMember(admin.id, group.id);
    const cookie = await login(admin.username, admin.password);
    expect((await call(`/api/groups/${group.id}/students`, { cookie })).status).toBe(200);
    await env.DB.prepare("DELETE FROM group_members WHERE user_id = ?").bind(admin.id).run();
    expect((await call(`/api/groups/${group.id}/students`, { cookie })).status).toBe(403);
  });
});

describe("dashboard flow", () => {
  it("reply sends to Telegram with reply_to_message_id, stores it, and unread counts work", async () => {
    const tg = mockTelegram();
    const admin = await makeUser();
    const group = await makeGroup();
    await addMember(admin.id, group.id);
    await addStudent(333, group.id);
    const inMsg = await env.DB.prepare(
      "INSERT INTO messages (group_id, telegram_id, direction, text, telegram_message_id, created_at) VALUES (?, 333, 'in', 'help', 77, 1) RETURNING id",
    )
      .bind(group.id)
      .first<{ id: number }>();
    await env.DB.prepare("UPDATE student_groups SET in_count = 1, last_message_at = 1 WHERE telegram_id = 333").run();
    const cookie = await login(admin.username, admin.password);

    let list = (await (await call(`/api/groups/${group.id}/students`, { cookie })).json()) as { students: { unread: number }[] };
    expect(list.students[0]!.unread).toBe(1);

    await call(`/api/groups/${group.id}/students/333/messages`, { cookie }); // opening marks read
    list = (await (await call(`/api/groups/${group.id}/students`, { cookie })).json()) as { students: { unread: number }[] };
    expect(list.students[0]!.unread).toBe(0);

    const res = await call(`/api/groups/${group.id}/students/333/messages`, { method: "POST", cookie, json: { text: "Here you go", reply_to: inMsg!.id } });
    expect(res.status).toBe(201);
    const body = tg.sent.find((c) => c.method === "sendMessage")!.body;
    expect(body).toMatchObject({ chat_id: 333, text: "Here you go", reply_parameters: { message_id: 77 } });
    const stored = await env.DB.prepare("SELECT direction, sender_user_id, reply_to_id FROM messages WHERE group_id = ? AND direction = 'out'").bind(group.id).first();
    expect(stored).toEqual({ direction: "out", sender_user_id: admin.id, reply_to_id: 77 });
  });

  it("paginates history 50 at a time", async () => {
    mockTelegram();
    const admin = await makeUser("superadmin");
    const group = await makeGroup();
    await addStudent(444, group.id);
    const stmts = Array.from({ length: 60 }, (_, i) =>
      env.DB.prepare("INSERT INTO messages (group_id, telegram_id, direction, text, created_at) VALUES (?, 444, 'in', ?, ?)").bind(group.id, `m${i}`, i),
    );
    await env.DB.batch(stmts);
    const cookie = await login(admin.username, admin.password);
    const p1 = (await (await call(`/api/groups/${group.id}/students/444/messages`, { cookie })).json()) as { messages: { id: number; text: string }[]; has_more: boolean };
    expect(p1.messages).toHaveLength(50);
    expect(p1.messages[0]!.text).toBe("m59");
    expect(p1.has_more).toBe(true);
    const p2 = (await (await call(`/api/groups/${group.id}/students/444/messages?before=${p1.messages[49]!.id}`, { cookie })).json()) as { messages: { text: string }[] };
    expect(p2.messages).toHaveLength(10);
    expect(p2.messages[0]!.text).toBe("m9");
  });

  it("serves documents as sandboxed attachments", async () => {
    mockTelegram();
    const admin = await makeUser("superadmin");
    const group = await makeGroup();
    await addStudent(555, group.id);
    const row = await env.DB.prepare(
      "INSERT INTO messages (group_id, telegram_id, direction, media_type, file_id, file_unique_id, file_name, created_at) VALUES (?, 555, 'in', 'document', 'F', 'U', 'evil\".html', 1) RETURNING id",
    )
      .bind(group.id)
      .first<{ id: number }>();
    const cookie = await login(admin.username, admin.password);
    const res = await call(`/api/groups/${group.id}/media/${row!.id}`, { cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="evil_.html"');
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(await res.text()).toBe("FILEBYTES");
  });

  it("shows raster images sent as files inline, but never SVG", async () => {
    mockTelegram();
    const admin = await makeUser("superadmin");
    const group = await makeGroup();
    await addStudent(556, group.id);
    const cookie = await login(admin.username, admin.password);
    for (const [name, type, disposition] of [
      ["Untitled.PNG", "image/png", "inline"],
      ["photo.jpeg", "image/jpeg", "inline"],
      ["logo.svg", "application/octet-stream", "attachment"],
    ] as const) {
      const row = await env.DB.prepare(
        "INSERT INTO messages (group_id, telegram_id, direction, media_type, file_id, file_unique_id, file_name, created_at) VALUES (?, 556, 'in', 'document', 'F', ?, ?, 1) RETURNING id",
      )
        .bind(group.id, name, name)
        .first<{ id: number }>();
      const res = await call(`/api/groups/${group.id}/media/${row!.id}`, { cookie });
      expect(res.headers.get("content-type")).toBe(type);
      expect(res.headers.get("content-disposition")).toBe(`${disposition}; filename="${name}"`);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      await res.body?.cancel();
    }
  });
});
