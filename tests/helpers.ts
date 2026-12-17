import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { hashPassword } from "../src/auth/password";
import worker from "../src/index";

export const ORIGIN = "https://dash.test";

/** Calls the Worker in-process so vi.spyOn(globalThis, "fetch") can mock Telegram. */
export async function call(path: string, init: RequestInit & { cookie?: string; json?: unknown } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.json !== undefined) headers.set("content-type", "application/json");
  if (init.method && init.method !== "GET" && !headers.has("origin")) headers.set("origin", ORIGIN);
  const req = new Request(ORIGIN + path, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

let seq = 0;
export async function makeUser(role: "admin" | "superadmin" = "admin", password = "correct horse battery") {
  const username = `${role}${++seq}@test`;
  const { hash, salt } = await hashPassword(password, 1000);
  const row = await env.DB.prepare("INSERT INTO users (username, password_hash, salt, role, active, created_at) VALUES (?, ?, ?, ?, 1, 0) RETURNING id")
    .bind(username, hash, salt, role)
    .first<{ id: number }>();
  return { id: row!.id, username, password };
}

export async function login(username: string, password: string): Promise<string> {
  // Unique IP per login so the per-IP rate limit does not trip across the suite.
  const res = await call("/api/login", { method: "POST", headers: { "cf-connecting-ip": `10.0.${++seq}` }, json: { username, password } });
  if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

export async function makeGroup(code = `g${++seq}`) {
  const row = await env.DB.prepare("INSERT INTO groups (name, code, created_at) VALUES (?, ?, 0) RETURNING id").bind(`Group ${code}`, code).first<{ id: number }>();
  return { id: row!.id, code };
}

export async function addMember(userId: number, groupId: number) {
  await env.DB.prepare("INSERT INTO group_members (user_id, group_id) VALUES (?, ?)").bind(userId, groupId).run();
}

export async function addStudent(telegramId: number, groupId: number) {
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO students (telegram_id, first_name, last_name, created_at) VALUES (?, 'Stu', 'Dent', 0)").bind(telegramId),
    env.DB.prepare("INSERT OR REPLACE INTO student_groups (telegram_id, group_id, selected_at) VALUES (?, ?, ?)").bind(telegramId, groupId, Date.now()),
  ]);
}

export interface SentCall {
  method: string;
  body: Record<string, unknown>;
  /** Uploaded file contents for multipart sends. */
  file?: string;
}

const FILE_FIELDS = ["photo", "video", "animation", "audio", "voice", "video_note", "document", "sticker"];

/** Mocks every Telegram call. Send methods answer with a realistic Message, like the real Bot API. */
export function mockTelegram() {
  let id = 5000;
  const sent: SentCall[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://telegram.mock/")) throw new Error(`unexpected fetch ${url}`);
    if (url.includes("/file/")) return new Response("FILEBYTES", { headers: { "content-length": "9" } });
    const method = url.split("/").pop()!;
    const headers = new Headers(init?.headers);
    const call: SentCall = { method, body: {} };
    if ((headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
      const form = await new Request("https://x/", { method: "POST", headers, body: init!.body as ReadableStream }).formData();
      for (const [k, v] of form) {
        if (typeof v === "string") call.body[k] = v;
        else call.file = await v.text();
      }
    } else if (init?.body) {
      call.body = JSON.parse(String(init.body));
    }
    sent.push(call);
    const base = { message_id: id++, date: 0, chat: { id: Number(call.body.chat_id), type: "private" } };
    const b = call.body as Record<string, any>;
    let result: unknown = true;
    if (method === "getFile") result = { file_path: "documents/x.html" };
    else if (method === "sendMessage") result = { ...base, text: b.text };
    else if (method === "sendLocation") result = { ...base, location: { latitude: b.latitude, longitude: b.longitude } };
    else if (method === "sendContact") result = { ...base, contact: { phone_number: b.phone_number, first_name: b.first_name, last_name: b.last_name } };
    else if (method === "sendPoll") result = { ...base, poll: { question: b.question, options: b.options.map((o: { text: string }) => ({ text: o.text, voter_count: 0 })) } };
    else if (method === "sendDice") result = { ...base, dice: { emoji: b.emoji, value: 4 } };
    else if (method.startsWith("send")) {
      const field = FILE_FIELDS.find((f) => method.toLowerCase() === `send${f.replace("_", "")}`)!;
      const f = { file_id: `sent-${field}`, file_unique_id: `u-${field}`, file_name: "upload.bin" };
      result = { ...base, [field]: field === "photo" ? [f] : f, caption: b.caption };
    }
    return Response.json({ ok: true, result });
  });
  return Object.assign(spy, { sent });
}

export function webhook(update: unknown, secret = "test-secret") {
  return call("/telegram/webhook", {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": secret },
    json: update,
  });
}
