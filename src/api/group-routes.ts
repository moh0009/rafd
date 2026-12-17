// Group-scoped routes. The router has already run requireGroup() for :gid before calling any of these,
// and every query below filters by that group_id.
import type { SessionUser } from "../auth/session";
import { broadcast } from "../durable/group-hub";
import { HttpError, int, json, readJson } from "../http";
import { downloadFile } from "../telegram/api";
import { parseContent, type TgMessage } from "../telegram/parse";
import { buildJsonSend, isFileType, MAX_UPLOAD, sendFile, sendJson } from "../telegram/send";

const PAGE = 50;

export async function myGroups(env: Env, user: SessionUser): Promise<Response> {
  const stmt =
    user.role === "superadmin"
      ? env.DB.prepare("SELECT id, name, code FROM groups ORDER BY name")
      : env.DB.prepare("SELECT g.id, g.name, g.code FROM groups g JOIN group_members m ON m.group_id = g.id WHERE m.user_id = ? ORDER BY g.name").bind(user.id);
  return json({ groups: (await stmt.all()).results });
}

export async function listStudents(env: Env, user: SessionUser, groupId: number): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT s.telegram_id, s.first_name, s.last_name, sg.last_message_at,
            MAX(sg.in_count - COALESCE(r.read_count, 0), 0) AS unread
     FROM student_groups sg
     JOIN students s ON s.telegram_id = sg.telegram_id
     LEFT JOIN admin_reads r ON r.user_id = ?1 AND r.group_id = sg.group_id AND r.telegram_id = sg.telegram_id
     WHERE sg.group_id = ?2
     ORDER BY sg.last_message_at IS NULL, sg.last_message_at DESC`,
  )
    .bind(user.id, groupId)
    .all();
  return json({ students: results });
}

/** History page, newest first. Cursor `before` is a message id from the previous page. Also marks the conversation read. */
export async function listMessages(env: Env, user: SessionUser, groupId: number, telegramId: number, url: URL): Promise<Response> {
  const beforeParam = url.searchParams.get("before");
  const before = beforeParam ? int(beforeParam, "before") : null;
  // sender_name lets every admin see which admin sent each outgoing message.
  const cols = `m.id, m.group_id, m.telegram_id, m.direction, m.text, m.media_type, m.file_name, m.caption, m.extra, m.telegram_message_id,
    m.reply_to_id, m.created_at, m.edited_at, m.sender_user_id, u.username AS sender_name`;
  const from = "messages m LEFT JOIN users u ON u.id = m.sender_user_id";
  const stmt = before
    ? env.DB.prepare(
        `SELECT ${cols} FROM ${from}
         WHERE m.group_id = ?1 AND m.telegram_id = ?2
           AND (m.created_at, m.id) < (SELECT created_at, id FROM messages WHERE id = ?3 AND group_id = ?1)
         ORDER BY m.created_at DESC, m.id DESC LIMIT ${PAGE}`,
      ).bind(groupId, telegramId, before)
    : env.DB.prepare(`SELECT ${cols} FROM ${from} WHERE m.group_id = ?1 AND m.telegram_id = ?2 ORDER BY m.created_at DESC, m.id DESC LIMIT ${PAGE}`).bind(
        groupId,
        telegramId,
      );
  const [page] = before ? [await stmt.all()] : await env.DB.batch([stmt, markReadStmt(env, user, groupId, telegramId)]);
  return json({ messages: page!.results, has_more: page!.results.length === PAGE });
}

function markReadStmt(env: Env, user: SessionUser, groupId: number, telegramId: number) {
  return env.DB.prepare(
    `INSERT INTO admin_reads (user_id, group_id, telegram_id, read_count)
     SELECT ?1, group_id, telegram_id, in_count FROM student_groups WHERE group_id = ?2 AND telegram_id = ?3
     ON CONFLICT(user_id, group_id, telegram_id) DO UPDATE SET read_count = excluded.read_count`,
  ).bind(user.id, groupId, telegramId);
}

export async function markRead(env: Env, user: SessionUser, groupId: number, telegramId: number): Promise<Response> {
  await markReadStmt(env, user, groupId, telegramId).run();
  return json({ ok: true });
}

/** Checks the student is in the group and resolves our reply_to message id to its Telegram message_id. */
async function prepareSend(env: Env, groupId: number, telegramId: number, replyTo: number | null): Promise<number | null> {
  const [member, target] = await env.DB.batch([
    env.DB.prepare("SELECT 1 FROM student_groups WHERE group_id = ? AND telegram_id = ?").bind(groupId, telegramId),
    env.DB.prepare("SELECT telegram_message_id FROM messages WHERE id = ? AND group_id = ? AND telegram_id = ?").bind(replyTo ?? -1, groupId, telegramId),
  ]);
  if (!member?.results.length) throw new HttpError(404, "Student is not in this group");
  const replyTgId = (target?.results[0] as { telegram_message_id: number | null } | undefined)?.telegram_message_id ?? null;
  if (replyTo !== null && replyTgId === null) throw new HttpError(404, "Message to reply to not found");
  return replyTgId;
}

const replyParams = (id: number | null) => (id ? { message_id: id, allow_sending_without_reply: true } : undefined);

/** Stores what Telegram actually sent (parsed from its returned Message) and pushes it to the group. */
async function storeSent(env: Env, user: SessionUser, groupId: number, telegramId: number, sent: TgMessage, replyTgId: number | null): Promise<Response> {
  const c = parseContent(sent) ?? { text: null, media_type: null, file_id: null, file_unique_id: null, file_name: null, caption: null, extra: null };
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO messages (group_id, telegram_id, direction, text, media_type, file_id, file_unique_id, file_name, caption, extra, telegram_message_id, reply_to_id, created_at, sender_user_id)
     VALUES (?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(groupId, telegramId, c.text, c.media_type, c.file_id, c.file_unique_id, c.file_name, c.caption, c.extra, sent.message_id, replyTgId, now, user.id)
    .first<{ id: number }>();
  const { file_id: _f, file_unique_id: _u, ...visible } = c;
  const message = {
    id: row!.id,
    group_id: groupId,
    telegram_id: telegramId,
    direction: "out",
    ...visible,
    telegram_message_id: sent.message_id,
    reply_to_id: replyTgId,
    created_at: now,
    edited_at: null,
    sender_user_id: user.id,
    sender_name: user.username,
  };
  await broadcast(env, groupId, { type: "message", message });
  return json({ message }, 201);
}

/** JSON sends: text, location, contact, poll, dice. */
export async function reply(req: Request, env: Env, user: SessionUser, groupId: number, telegramId: number): Promise<Response> {
  const body = await readJson(req);
  const { method, payload } = buildJsonSend(body);
  const replyTo = body.reply_to == null ? null : int(body.reply_to, "reply_to");
  const replyTgId = await prepareSend(env, groupId, telegramId, replyTo);
  const sent = await sendJson(env, telegramId, method, { ...payload, reply_parameters: replyParams(replyTgId) });
  return storeSent(env, user, groupId, telegramId, sent, replyTgId);
}

/** File sends: raw file in the body, metadata in the query string (?type=&filename=&caption=&reply_to=). */
export async function upload(req: Request, env: Env, user: SessionUser, groupId: number, telegramId: number, url: URL): Promise<Response> {
  const type = url.searchParams.get("type");
  if (!isFileType(type)) throw new HttpError(400, "Unknown file type");
  const size = Number(req.headers.get("content-length") ?? "NaN");
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(411, "Content-Length required");
  if (size > MAX_UPLOAD) throw new HttpError(413, "Files over 50 MB cannot be sent by bots");
  if (!req.body) throw new HttpError(400, "Empty upload");
  const caption = (url.searchParams.get("caption") ?? "").trim();
  if (caption.length > 1024) throw new HttpError(400, "caption must be at most 1024 characters");
  const replyParam = url.searchParams.get("reply_to");
  const replyTgId = await prepareSend(env, groupId, telegramId, replyParam ? int(replyParam, "reply_to") : null);
  const fields: Record<string, string> = {};
  if (caption) fields.caption = caption;
  if (replyTgId) fields.reply_parameters = JSON.stringify(replyParams(replyTgId));
  const sent = await sendFile(env, telegramId, type, req.body, size, url.searchParams.get("filename") ?? type, fields);
  return storeSent(env, user, groupId, telegramId, sent, replyTgId);
}

// Telegram serves files as octet-stream; we set a type only for inline-safe media.
// Documents and audio are always downloaded, never rendered, so an uploaded HTML/SVG file cannot run script.
const INLINE_TYPES: Record<string, string> = {
  photo: "image/jpeg",
  sticker: "image/webp",
  voice: "audio/ogg",
  video: "video/mp4",
  animation: "video/mp4",
  video_note: "video/mp4",
};

// Image files sent "as a file" arrive as documents. Raster formats are safe to show inline (never SVG).
const IMAGE_DOCS: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

export function imageDocType(mediaType: string, fileName: string | null): string | undefined {
  if (mediaType !== "document" || !fileName) return undefined;
  return IMAGE_DOCS[fileName.split(".").pop()!.toLowerCase()];
}

export async function media(env: Env, groupId: number, messageId: number): Promise<Response> {
  const msg = await env.DB.prepare("SELECT media_type, file_id, file_name FROM messages WHERE id = ? AND group_id = ? AND file_id IS NOT NULL")
    .bind(messageId, groupId)
    .first<{ media_type: string; file_id: string; file_name: string | null }>();
  if (!msg) throw new HttpError(404, "No media");
  let upstream: Response;
  try {
    upstream = await downloadFile(env, msg.file_id);
  } catch {
    throw new HttpError(502, "Could not fetch file from Telegram (bots cannot download files over 20 MB, or files received before the bot token changed)");
  }
  if (!upstream.ok || !upstream.body) throw new HttpError(502, "Could not fetch file from Telegram");
  const inline = INLINE_TYPES[msg.media_type] ?? imageDocType(msg.media_type, msg.file_name);
  const safeName = (msg.file_name ?? `${msg.media_type}-${messageId}`).replace(/[^\w.\- ]/g, "_");
  const headers = new Headers({
    "content-type": inline ?? "application/octet-stream",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename="${safeName}"`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    "cache-control": "private, max-age=3600",
  });
  const len = upstream.headers.get("content-length");
  if (len) headers.set("content-length", len);
  return new Response(upstream.body, { headers });
}
