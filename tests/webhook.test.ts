import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCommand, parseContent, type TgMessage } from "../src/telegram/parse";
import { addStudent, makeGroup, mockTelegram, webhook } from "./helpers";

afterEach(() => vi.restoreAllMocks());

let mid = 1;
function msg(from: number, extra: Partial<TgMessage>): TgMessage {
  return { message_id: mid++, date: 0, chat: { id: from, type: "private" }, from: { id: from, is_bot: false, first_name: "Ann", last_name: "Lee" }, ...extra };
}
const file = (id: string, name?: string) => ({ file_id: `fid-${id}`, file_unique_id: `uid-${id}`, ...(name ? { file_name: name } : {}) });
const sentTexts = (spy: ReturnType<typeof mockTelegram>) => spy.sent.filter((c) => c.method === "sendMessage").map((c) => c.body as Record<string, any>);

describe("webhook secret", () => {
  it("rejects a missing or wrong secret with 401 and stores nothing", async () => {
    const spy = mockTelegram();
    const update = { update_id: 1, message: msg(900, { text: "hi" }) };
    expect((await webhook(update, "")).status).toBe(401);
    expect((await webhook(update, "wrong-secret")).status).toBe(401);
    expect((await webhook(update, "test-secret-but-longer")).status).toBe(401);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM students WHERE telegram_id = 900").first("n")).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("accepts the right secret", async () => {
    mockTelegram();
    expect((await webhook({ update_id: 2, message: msg(901, { text: "hi" }) })).status).toBe(200);
  });
});

describe("parseContent", () => {
  it("prefers animation over its document twin and keeps the largest photo", () => {
    expect(parseContent(msg(1, { animation: file("a", "a.mp4"), document: file("d", "a.mp4") }))?.media_type).toBe("animation");
    expect(parseContent(msg(1, { photo: [file("small"), file("big")] }))?.file_id).toBe("fid-big");
  });
  it("returns null for unsupported messages", () => {
    expect(parseContent(msg(1, {}))).toBeNull();
    expect(parseContent({ ...msg(1, {}), ...({ game: { title: "g" } } as object) })).toBeNull();
  });
  it("parses commands", () => {
    expect(parseCommand("/start abc_1")).toEqual({ cmd: "start", arg: "abc_1" });
    expect(parseCommand("/group@MyBot")).toEqual({ cmd: "group", arg: "" });
    expect(parseCommand("hello /start")).toBeNull();
  });
});

describe("message storage", () => {
  let group: { id: number; code: string };
  let student = 1000;
  beforeEach(async () => {
    student++; // storage is shared between tests in a file, so each test gets its own student
    group = await makeGroup();
    await addStudent(student, group.id);
  });

  const cases: [string, Partial<TgMessage>, Record<string, unknown>][] = [
    ["text", { text: "hello" }, { media_type: null, text: "hello", file_id: null }],
    ["photo", { photo: [file("p1"), file("p2")], caption: "look" }, { media_type: "photo", file_id: "fid-p2", file_unique_id: "uid-p2", caption: "look" }],
    ["document", { document: file("d", "notes.pdf"), caption: "hw" }, { media_type: "document", file_name: "notes.pdf", caption: "hw" }],
    ["voice", { voice: file("v") }, { media_type: "voice", file_id: "fid-v" }],
    ["audio", { audio: file("au", "song.mp3") }, { media_type: "audio", file_name: "song.mp3" }],
    ["video", { video: file("vi", "clip.mp4"), caption: "c" }, { media_type: "video", file_name: "clip.mp4", caption: "c" }],
    ["animation", { animation: file("an", "gif.mp4"), document: file("an", "gif.mp4") }, { media_type: "animation", file_id: "fid-an" }],
    ["sticker", { sticker: { ...file("st"), emoji: "👍" } }, { media_type: "sticker", text: "👍", file_id: "fid-st" }],
    ["video_note", { video_note: file("vn") }, { media_type: "video_note", file_id: "fid-vn" }],
    ["location", { location: { latitude: 24.7, longitude: 46.6 } }, { media_type: "location", file_id: null, extra: '{"latitude":24.7,"longitude":46.6}' }],
    [
      "venue",
      { venue: { location: { latitude: 1, longitude: 2 }, title: "School", address: "Main St" }, location: { latitude: 1, longitude: 2 } },
      { media_type: "venue", extra: '{"latitude":1,"longitude":2,"title":"School","address":"Main St"}' },
    ],
    ["contact", { contact: { phone_number: "+100", first_name: "Bo" } }, { media_type: "contact", extra: '{"phone_number":"+100","first_name":"Bo","last_name":""}' }],
    [
      "poll",
      { poll: { question: "Q?", options: [{ text: "a", voter_count: 1 }, { text: "b", voter_count: 0 }] } },
      { media_type: "poll", text: "📊 Q?", extra: '{"question":"Q?","options":[{"text":"a","voter_count":1},{"text":"b","voter_count":0}]}' },
    ],
    ["dice", { dice: { emoji: "🎲", value: 6 } }, { media_type: "dice", text: "🎲 6", extra: '{"emoji":"🎲","value":6}' }],
  ];

  for (const [name, extra, expected] of cases) {
    it(`stores ${name} metadata (no bytes) in the student's current group`, async () => {
      const spy = mockTelegram();
      const m = msg(student, extra);
      expect((await webhook({ update_id: m.message_id, message: m })).status).toBe(200);
      const row = await env.DB.prepare("SELECT * FROM messages WHERE telegram_id = ? AND telegram_message_id = ?").bind(student, m.message_id).first();
      expect(row).toMatchObject({ group_id: group.id, direction: "in", ...expected });
      // No Telegram call is needed to store a message (only the DO broadcast).
      expect(sentTexts(spy)).toEqual([]);
      const sg = await env.DB.prepare("SELECT in_count FROM student_groups WHERE telegram_id = ? AND group_id = ?").bind(student, group.id).first("in_count");
      expect(sg).toBe(1);
    });
  }

  it("ignores duplicate deliveries of the same update", async () => {
    mockTelegram();
    const m = msg(student, { text: "once" });
    await webhook({ update_id: 1, message: m });
    await webhook({ update_id: 1, message: m });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE telegram_id = ?").bind(student).first("n")).toBe(1);
  });

  it("replies politely to unsupported types and stores nothing", async () => {
    const spy = mockTelegram();
    await webhook({ update_id: 3, message: { ...msg(student, {}), game: { title: "g" } } });
    expect(sentTexts(spy)[0]!).toMatchObject({ chat_id: student, text: expect.stringContaining("isn't supported yet") });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE telegram_id = ?").bind(student).first("n")).toBe(0);
  });

  it("edited_message updates text and marks edited", async () => {
    mockTelegram();
    const m = msg(student, { text: "frist" });
    await webhook({ update_id: 4, message: m });
    await webhook({ update_id: 5, edited_message: { ...m, text: "first" } });
    const row = await env.DB.prepare("SELECT text, edited_at FROM messages WHERE telegram_id = ? AND telegram_message_id = ?").bind(student, m.message_id).first<{ text: string; edited_at: number }>();
    expect(row!.text).toBe("first");
    expect(row!.edited_at).toBeGreaterThan(0);
  });

  it("does not store the username", async () => {
    mockTelegram();
    const m = msg(student, { text: "x" });
    (m.from as Record<string, unknown>).username = "secret_handle";
    await webhook({ update_id: 6, message: m });
    const row = await env.DB.prepare("SELECT * FROM students WHERE telegram_id = ?").bind(student).first();
    expect(JSON.stringify(row)).not.toContain("secret_handle");
  });
});

describe("group selection", () => {
  it("/start <code> joins the group and later messages go there", async () => {
    const spy = mockTelegram();
    const g = await makeGroup("math101");
    await webhook({ update_id: 10, message: msg(2000, { text: "/start math101" }) });
    expect(await env.DB.prepare("SELECT group_id FROM student_groups WHERE telegram_id = 2000").first("group_id")).toBe(g.id);
    expect(sentTexts(spy)[0]!.text).toContain("Group math101");
    await webhook({ update_id: 11, message: msg(2000, { text: "question" }) });
    expect(await env.DB.prepare("SELECT group_id FROM messages WHERE telegram_id = 2000").first("group_id")).toBe(g.id);
  });

  it("an invalid code shows an inline keyboard of the student's groups", async () => {
    const spy = mockTelegram();
    const g = await makeGroup();
    await addStudent(2001, g.id);
    await webhook({ update_id: 12, message: msg(2001, { text: "/group nope" }) });
    const sent = sentTexts(spy)[0]!;
    expect(sent.text).toContain("not valid");
    expect(sent.reply_markup.inline_keyboard[0][0]).toEqual({ text: `Group ${g.code}`, callback_data: `g:${g.id}` });
  });

  it("a message without a group is not stored and prompts for the link", async () => {
    const spy = mockTelegram();
    await webhook({ update_id: 13, message: msg(2002, { text: "hi" }) });
    expect(sentTexts(spy)[0]!.text).toContain("not in a group");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE telegram_id = 2002").first("n")).toBe(0);
  });

  it("callback switches only to a group the student already joined", async () => {
    mockTelegram();
    const a = await makeGroup();
    const b = await makeGroup();
    const other = await makeGroup();
    await addStudent(2003, a.id);
    await addStudent(2003, b.id);
    await env.DB.prepare("UPDATE student_groups SET selected_at = 1 WHERE telegram_id = 2003").run();
    await webhook({ update_id: 14, callback_query: { id: "cq1", from: { id: 2003, first_name: "A" }, data: `g:${a.id}` } });
    await webhook({ update_id: 15, callback_query: { id: "cq2", from: { id: 2003, first_name: "A" }, data: `g:${other.id}` } });
    const cur = await env.DB.prepare("SELECT group_id FROM student_groups WHERE telegram_id = 2003 ORDER BY selected_at DESC LIMIT 1").first("group_id");
    expect(cur).toBe(a.id);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM student_groups WHERE telegram_id = 2003 AND group_id = ?").bind(other.id).first("n")).toBe(0);
  });
});
