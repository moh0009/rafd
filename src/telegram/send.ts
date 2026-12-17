// Builds outgoing Telegram sends for every message type the dashboard supports.
import { HttpError } from "../http";
import type { FileType } from "./parse";
import { TelegramError, tg } from "./api";
import type { TgMessage } from "./parse";

/** Telegram's upload limit for bots is 50 MB (photos 10 MB, enforced by Telegram). */
export const MAX_UPLOAD = 50 * 1024 * 1024;

const FILE_METHODS: Record<FileType, string> = {
  photo: "sendPhoto",
  video: "sendVideo",
  animation: "sendAnimation",
  audio: "sendAudio",
  voice: "sendVoice",
  video_note: "sendVideoNote",
  document: "sendDocument",
  sticker: "sendSticker",
};
const NO_CAPTION: FileType[] = ["sticker", "video_note"];

const num = (v: unknown, name: string, min: number, max: number): number => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new HttpError(400, `${name} must be a number between ${min} and ${max}`);
  return v;
};
const text = (v: unknown, name: string, min: number, max: number): string => {
  const t = typeof v === "string" ? v.trim() : "";
  if (t.length < min || t.length > max) throw new HttpError(400, `${name} must be ${min}-${max} characters`);
  return t;
};

/** Validates a JSON send body and returns the Bot API method and payload (without chat_id). */
export function buildJsonSend(body: Record<string, unknown>): { method: string; payload: Record<string, unknown> } {
  const kind = body.kind ?? "text";
  switch (kind) {
    case "text":
      return { method: "sendMessage", payload: { text: text(body.text, "text", 1, 4096) } };
    case "location":
      return { method: "sendLocation", payload: { latitude: num(body.latitude, "latitude", -90, 90), longitude: num(body.longitude, "longitude", -180, 180) } };
    case "contact":
      return {
        method: "sendContact",
        payload: { phone_number: text(body.phone_number, "phone_number", 3, 32), first_name: text(body.first_name, "first_name", 1, 64), last_name: text(body.last_name ?? "", "last_name", 0, 64) || undefined },
      };
    case "poll": {
      const options = Array.isArray(body.options) ? body.options.map((o, i) => text(o, `option ${i + 1}`, 1, 100)) : [];
      if (options.length < 2 || options.length > 12) throw new HttpError(400, "A poll needs 2-12 options");
      return { method: "sendPoll", payload: { question: text(body.question, "question", 1, 300), options: options.map((t) => ({ text: t })) } };
    }
    case "dice": {
      const emoji = typeof body.emoji === "string" && ["🎲", "🎯", "🏀", "⚽", "🎳", "🎰"].includes(body.emoji) ? body.emoji : "🎲";
      return { method: "sendDice", payload: { emoji } };
    }
    default:
      throw new HttpError(400, "Unknown message kind");
  }
}

export function isFileType(v: unknown): v is FileType {
  return typeof v === "string" && v in FILE_METHODS;
}

function sendError(e: unknown): never {
  if (e instanceof TelegramError) throw new HttpError(502, e.status === 403 ? "The student has blocked the bot" : `Telegram rejected the message: ${e.message.replace(/^Telegram \w+ failed \(\d+\): /, "")}`);
  throw e;
}

export async function sendJson(env: Env, chatId: number, method: string, payload: Record<string, unknown>): Promise<TgMessage> {
  return tg<TgMessage>(env, method, { chat_id: chatId, ...payload }).catch(sendError);
}

/**
 * Streams an upload straight from the dashboard request to Telegram as multipart/form-data,
 * without buffering or parsing the file in the Worker (keeps CPU and memory low).
 */
export async function sendFile(
  env: Env,
  chatId: number,
  type: FileType,
  file: ReadableStream<Uint8Array>,
  size: number,
  fileName: string,
  fields: Record<string, string>,
): Promise<TgMessage> {
  const boundary = `----bm${crypto.randomUUID().replace(/-/g, "")}`;
  const enc = new TextEncoder();
  const all: Record<string, string> = { chat_id: String(chatId), ...fields };
  if (NO_CAPTION.includes(type)) delete all.caption;
  let head = "";
  for (const [k, v] of Object.entries(all)) head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  // Sanitized: no quotes, backslashes or line breaks can reach the header.
  const safeName = fileName.replace(/["\\\r\n]/g, "_").slice(0, 200) || "file";
  head += `--${boundary}\r\nContent-Disposition: form-data; name="${type}"; filename="${safeName}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const prefix = enc.encode(head);
  const suffix = enc.encode(`\r\n--${boundary}--\r\n`);

  const { readable, writable } = new FixedLengthStream(prefix.length + size + suffix.length);
  const pump = (async () => {
    let w = writable.getWriter();
    await w.write(prefix);
    w.releaseLock();
    await file.pipeTo(writable, { preventClose: true });
    w = writable.getWriter();
    await w.write(suffix);
    await w.close();
  })();

  const send = fetch(`${env.TELEGRAM_API_BASE}/bot${env.TELEGRAM_BOT_TOKEN}/${FILE_METHODS[type]}`, {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body: readable,
  });
  const [res] = await Promise.all([send, pump]).catch(() => {
    throw new HttpError(400, "Upload failed (size did not match Content-Length?)");
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: TgMessage; description?: string };
  if (!data.ok || !data.result) sendError(new TelegramError(FILE_METHODS[type], res.status, data.description ?? "unknown error"));
  return data.result;
}
