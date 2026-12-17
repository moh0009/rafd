import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addMember, addStudent, call, login, makeGroup, makeUser, mockTelegram } from "./helpers";

afterEach(() => vi.restoreAllMocks());

type Msg = { id: number; direction: string; sender_name: string | null; media_type: string | null; text: string | null; caption: string | null; extra: string | null };

async function setup() {
  const tg = mockTelegram();
  const group = await makeGroup();
  const tid = 7000 + group.id;
  await addStudent(tid, group.id);
  const a1 = await makeUser();
  const a2 = await makeUser();
  await addMember(a1.id, group.id);
  await addMember(a2.id, group.id);
  return { tg, group, tid, a1, a2, c1: await login(a1.username, a1.password), c2: await login(a2.username, a2.password) };
}

describe("sender names", () => {
  it("every admin sees which admin sent an outgoing message", async () => {
    const { group, tid, a1, c1, c2 } = await setup();
    const res = await call(`/api/groups/${group.id}/students/${tid}/messages`, { method: "POST", cookie: c1, json: { text: "from admin 1" } });
    expect(((await res.json()) as { message: Msg }).message.sender_name).toBe(a1.username);
    const hist = (await (await call(`/api/groups/${group.id}/students/${tid}/messages`, { cookie: c2 })).json()) as { messages: Msg[] };
    expect(hist.messages[0]).toMatchObject({ direction: "out", sender_name: a1.username, text: "from admin 1" });
  });

  it("superadmin can reply in any group and is named too", async () => {
    const { group, tid, c2 } = await setup();
    const s = await makeUser("superadmin");
    const cs = await login(s.username, s.password);
    expect((await call(`/api/groups/${group.id}/students/${tid}/messages`, { method: "POST", cookie: cs, json: { text: "hi" } })).status).toBe(201);
    const hist = (await (await call(`/api/groups/${group.id}/students/${tid}/messages`, { cookie: c2 })).json()) as { messages: Msg[] };
    expect(hist.messages[0]!.sender_name).toBe(s.username);
  });
});

describe("sending every message type", () => {
  const jsonCases: [Record<string, unknown>, string, Partial<Msg>][] = [
    [{ kind: "location", latitude: 24.5, longitude: 46.5 }, "sendLocation", { media_type: "location", extra: '{"latitude":24.5,"longitude":46.5}' }],
    [{ kind: "contact", first_name: "Office", phone_number: "+123456" }, "sendContact", { media_type: "contact" }],
    [{ kind: "poll", question: "When?", options: ["Mon", "Tue"] }, "sendPoll", { media_type: "poll", text: "📊 When?" }],
    [{ kind: "dice", emoji: "🎯" }, "sendDice", { media_type: "dice", text: "🎯 4" }],
  ];
  for (const [body, method, expected] of jsonCases) {
    it(`sends ${body.kind} with ${method} and stores it`, async () => {
      const { tg, group, tid, c1 } = await setup();
      const res = await call(`/api/groups/${group.id}/students/${tid}/messages`, { method: "POST", cookie: c1, json: body });
      expect(res.status).toBe(201);
      expect(tg.sent.at(-1)!.method).toBe(method);
      expect(tg.sent.at(-1)!.body.chat_id).toBe(tid);
      expect(((await res.json()) as { message: Msg }).message).toMatchObject({ direction: "out", ...expected });
    });
  }

  it("validates JSON sends", async () => {
    const { group, tid, c1 } = await setup();
    const bad = [{ kind: "poll", question: "Q", options: ["only one"] }, { kind: "location", latitude: 200, longitude: 0 }, { kind: "nope" }, { kind: "text", text: "" }];
    for (const json of bad) expect((await call(`/api/groups/${group.id}/students/${tid}/messages`, { method: "POST", cookie: c1, json })).status).toBe(400);
  });

  for (const type of ["photo", "video", "animation", "audio", "voice", "video_note", "document", "sticker"]) {
    it(`streams a ${type} upload to Telegram as multipart`, async () => {
      const { tg, group, tid, c1 } = await setup();
      const q = new URLSearchParams({ type, filename: 'my "file".bin', caption: "see this" });
      const res = await call(`/api/groups/${group.id}/students/${tid}/upload?${q}`, {
        method: "POST",
        cookie: c1,
        headers: { "content-type": "application/octet-stream", "content-length": "11" },
        body: "hello world",
      });
      expect(res.status).toBe(201);
      const sent = tg.sent.at(-1)!;
      expect(sent.file).toBe("hello world");
      expect(sent.body.chat_id).toBe(String(tid));
      // Telegram does not accept captions on stickers and video notes.
      expect(sent.body.caption).toBe(type === "sticker" || type === "video_note" ? undefined : "see this");
      const { message } = (await res.json()) as { message: Msg };
      expect(message.media_type).toBe(type);
      const row = await env.DB.prepare("SELECT file_id FROM messages WHERE id = ?").bind(message.id).first("file_id");
      expect(row).toBe(`sent-${type}`); // stored, so the dashboard can show it through the media route
    });
  }

  it("rejects uploads without a known type or too large", async () => {
    const { group, tid, c1 } = await setup();
    const base = `/api/groups/${group.id}/students/${tid}/upload`;
    expect((await call(`${base}?type=exe`, { method: "POST", cookie: c1, body: "x", headers: { "content-length": "1" } })).status).toBe(400);
    expect((await call(`${base}?type=document`, { method: "POST", cookie: c1, body: "x", headers: { "content-length": String(51 * 1024 * 1024) } })).status).toBe(413);
  });
});

describe("group CRUD (superadmin)", () => {
  it("renames, changes code, and deletes with all messages", async () => {
    mockTelegram();
    const s = await makeUser("superadmin");
    const cookie = await login(s.username, s.password);
    const g = await makeGroup();
    const other = await makeGroup();
    await addStudent(8000, g.id);
    await env.DB.prepare("INSERT INTO messages (group_id, telegram_id, direction, text, created_at) VALUES (?, 8000, 'in', 'x', 1)").bind(g.id).run();

    expect((await call(`/api/admin/groups/${g.id}`, { method: "PATCH", cookie, json: { name: "Renamed", code: "renamed_code" } })).status).toBe(200);
    expect(await env.DB.prepare("SELECT name || '/' || code FROM groups WHERE id = ?").bind(g.id).first()).toEqual({ "name || '/' || code": "Renamed/renamed_code" });
    expect((await call(`/api/admin/groups/${g.id}`, { method: "PATCH", cookie, json: { code: other.code } })).status).toBe(409);
    expect((await call(`/api/admin/groups/${g.id}`, { method: "PATCH", cookie, json: { code: "bad code" } })).status).toBe(400);
    expect((await call(`/api/admin/groups/999999`, { method: "PATCH", cookie, json: { name: "x" } })).status).toBe(404);

    expect((await call(`/api/admin/groups/${g.id}`, { method: "DELETE", cookie })).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE group_id = ?").bind(g.id).first("n")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM student_groups WHERE group_id = ?").bind(g.id).first("n")).toBe(0);
    expect((await call(`/api/groups/${g.id}/students`, { cookie })).status).toBe(404);
    expect((await call(`/api/admin/groups/${g.id}`, { method: "DELETE", cookie })).status).toBe(404);
  });
});
