// Fake Telegram Bot API for `wrangler dev`. Set TELEGRAM_API_BASE=http://127.0.0.1:8790 in .dev.vars.
// Send methods answer with a Message shaped like the real API; file downloads return a tiny PNG.
import { createServer } from "node:http";

let nextId = 1000;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
const FILE_FIELDS = ["photo", "video", "animation", "audio", "voice", "video_note", "document", "sticker"];

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks);
  if (req.url?.startsWith("/file/")) {
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(PNG);
    return;
  }
  const method = req.url?.split("/").pop() ?? "";
  const ctype = req.headers["content-type"] ?? "";
  let b: Record<string, any> = {};
  let fileSize = 0;
  if (ctype.startsWith("multipart/")) {
    const form = await new Request("http://x/", { method: "POST", headers: { "content-type": ctype }, body: raw }).formData();
    for (const [k, v] of form) typeof v === "string" ? (b[k] = v) : (fileSize = v.size);
  } else if (raw.length) b = JSON.parse(raw.toString());
  console.log(method, JSON.stringify(b), fileSize ? `(+${fileSize} bytes file)` : "");

  const base = { message_id: nextId++, date: Math.floor(Date.now() / 1000), chat: { id: Number(b.chat_id), type: "private" } };
  let result: unknown = true;
  if (method === "getFile") result = { file_path: "photos/mock.png" };
  else if (method === "sendMessage") result = { ...base, text: b.text };
  else if (method === "sendLocation") result = { ...base, location: { latitude: b.latitude, longitude: b.longitude } };
  else if (method === "sendContact") result = { ...base, contact: { phone_number: b.phone_number, first_name: b.first_name, last_name: b.last_name } };
  else if (method === "sendPoll") result = { ...base, poll: { question: b.question, options: b.options.map((o: { text: string }) => ({ text: o.text, voter_count: 0 })) } };
  else if (method === "sendDice") result = { ...base, dice: { emoji: b.emoji, value: 1 + Math.floor(Math.random() * 6) } };
  else if (method.startsWith("send")) {
    const field = FILE_FIELDS.find((f) => method.toLowerCase() === `send${f.replace("_", "")}`) ?? "document";
    const f = { file_id: `mock-${field}-${nextId}`, file_unique_id: `u${nextId}`, file_name: "upload.bin" };
    result = { ...base, [field]: field === "photo" ? [f] : f, caption: b.caption };
  }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result }));
}).listen(8790, "127.0.0.1", () => console.log("Mock Telegram API on http://127.0.0.1:8790"));
