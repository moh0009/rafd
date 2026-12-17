import { constantTimeEqual } from "../auth/password";
import { broadcast } from "../durable/group-hub";
import { json } from "../http";
import { sendMessage, tg } from "./api";
import { GROUP_CODE_RE, parseCommand, parseContent, type TgMessage, type TgUpdate } from "./parse";

const enc = new TextEncoder();

export async function handleWebhook(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const given = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!env.TELEGRAM_WEBHOOK_SECRET || !constantTimeEqual(enc.encode(given), enc.encode(env.TELEGRAM_WEBHOOK_SECRET))) {
    return new Response("Unauthorized", { status: 401 });
  }
  // Telegram updates are small; refuse anything big before parsing.
  if (Number(req.headers.get("content-length") ?? "0") > 262_144) return new Response("Too large", { status: 413 });

  let update: TgUpdate;
  try {
    update = (await req.json()) as TgUpdate;
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }

  // Replies to the student and DO pushes run after the 200 so Telegram is acknowledged quickly.
  const later = (p: Promise<unknown>) => ctx.waitUntil(p.catch((e: unknown) => console.error("webhook task failed:", (e as Error).message)));

  try {
    if (update.message) await onMessage(env, update.message, later);
    else if (update.edited_message) await onEdit(env, update.edited_message, later);
    else if (update.callback_query) await onCallback(env, update.callback_query, later);
  } catch (e) {
    // Return 500 so Telegram retries; inserts are idempotent via idx_messages_tg.
    console.error("webhook failed:", (e as Error).message);
    return new Response("Error", { status: 500 });
  }
  return json({ ok: true });
}

type Later = (p: Promise<unknown>) => void;

async function upsertStudent(db: D1Database, from: { id: number; first_name: string; last_name?: string }) {
  const first = String(from.first_name ?? "").slice(0, 128) || "?";
  const last = from.last_name ? String(from.last_name).slice(0, 128) : null;
  // The WHERE avoids a row write on every message when the name did not change.
  await db
    .prepare(
      `INSERT INTO students (telegram_id, first_name, last_name, created_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(telegram_id) DO UPDATE SET first_name = ?2, last_name = ?3
       WHERE first_name IS NOT ?2 OR last_name IS NOT ?3`,
    )
    .bind(from.id, first, last, Date.now())
    .run();
}

async function studentGroups(db: D1Database, telegramId: number) {
  const { results } = await db
    .prepare(
      `SELECT g.id, g.name FROM student_groups sg JOIN groups g ON g.id = sg.group_id
       WHERE sg.telegram_id = ? ORDER BY sg.selected_at DESC`,
    )
    .bind(telegramId)
    .all<{ id: number; name: string }>();
  return results;
}

function groupKeyboard(groups: { id: number; name: string }[]) {
  return { inline_keyboard: groups.map((g) => [{ text: g.name, callback_data: `g:${g.id}` }]) };
}

// RAFD voice: warm and brief, Arabic first, then English. Never blame the student.
const TEXT = {
  welcome: "أهلاً بك في رَفْد 👋\nWelcome to RAFD!",
  switchGroup: "اختر المجموعة التي تريد مراسلتها.\nChoose the group you want to message.",
  badCode: "رمز المجموعة هذا غير صحيح.\nThat group code is not valid.",
  noGroup: "لم تنضم إلى مجموعة بعد.\nYou are not in a group yet.",
  openLink: "افتح الرابط الذي أرسله لك معلّمك، أو أرسل ‎/group <code>.\nPlease open the link your teacher gave you, or send /group <code>.",
  choose: "اختر مجموعة · Choose a group:",
  joined: (name: string) => `أنت الآن تراسل مجموعة «${name}». أرسل سؤالك هنا.\nYou are now messaging ${name}. Send your question here.`,
  unsupported: "عذراً، هذا النوع من الرسائل غير مدعوم بعد. جرّب نصاً أو صورة أو ملفاً.\nSorry, this message type isn't supported yet. Try text, a photo or a file.",
  switched: (name: string) => `أنت الآن تراسل: ${name} · Now messaging: ${name}`,
  notInGroup: "لست عضواً في هذه المجموعة · You are not in that group.",
};

async function promptForGroup(env: Env, chatId: number, intro: string, later: Later) {
  const groups = await studentGroups(env.DB, chatId);
  if (groups.length === 0) {
    later(sendMessage(env, chatId, `${intro}\n\n${TEXT.openLink}`));
  } else {
    later(sendMessage(env, chatId, `${intro}\n\n${TEXT.choose}`, { reply_markup: groupKeyboard(groups) }));
  }
}

async function joinGroup(env: Env, chatId: number, code: string, later: Later) {
  const group = GROUP_CODE_RE.test(code)
    ? await env.DB.prepare("SELECT id, name FROM groups WHERE code = ?").bind(code).first<{ id: number; name: string }>()
    : null;
  if (!group) return promptForGroup(env, chatId, TEXT.badCode, later);
  await env.DB.prepare(
    `INSERT INTO student_groups (telegram_id, group_id, selected_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(telegram_id, group_id) DO UPDATE SET selected_at = ?3`,
  )
    .bind(chatId, group.id, Date.now())
    .run();
  later(sendMessage(env, chatId, TEXT.joined(group.name)));
}

async function onMessage(env: Env, m: TgMessage, later: Later) {
  // Only private chats with real users are supported.
  if (m.chat?.type !== "private" || !m.from || m.from.is_bot) return;
  const chatId = m.from.id;
  await upsertStudent(env.DB, m.from);

  const cmd = typeof m.text === "string" ? parseCommand(m.text) : null;
  if (cmd?.cmd === "start" || cmd?.cmd === "group") {
    if (cmd.arg) return joinGroup(env, chatId, cmd.arg, later);
    return promptForGroup(env, chatId, cmd.cmd === "start" ? TEXT.welcome : TEXT.switchGroup, later);
  }

  const content = parseContent(m);
  if (!content) {
    later(sendMessage(env, chatId, TEXT.unsupported));
    return;
  }

  const current = await env.DB.prepare("SELECT group_id FROM student_groups WHERE telegram_id = ? ORDER BY selected_at DESC LIMIT 1")
    .bind(chatId)
    .first<{ group_id: number }>();
  if (!current) return promptForGroup(env, chatId, TEXT.noGroup, later);

  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT OR IGNORE INTO messages
       (group_id, telegram_id, direction, text, media_type, file_id, file_unique_id, file_name, caption, extra, telegram_message_id, reply_to_id, created_at)
     VALUES (?, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING id`,
  )
    .bind(
      current.group_id,
      chatId,
      content.text,
      content.media_type,
      content.file_id,
      content.file_unique_id,
      content.file_name,
      content.caption,
      content.extra,
      m.message_id,
      m.reply_to_message?.message_id ?? null,
      now,
    )
    .first<{ id: number }>();
  if (!row) return; // Telegram retry of a message we already stored.

  await env.DB.prepare("UPDATE student_groups SET last_message_at = ?, in_count = in_count + 1 WHERE telegram_id = ? AND group_id = ?")
    .bind(now, chatId, current.group_id)
    .run();

  later(
    broadcast(env, current.group_id, {
      type: "message",
      message: {
        id: row.id,
        group_id: current.group_id,
        telegram_id: chatId,
        direction: "in",
        ...content,
        telegram_message_id: m.message_id,
        reply_to_id: m.reply_to_message?.message_id ?? null,
        created_at: now,
        edited_at: null,
        sender_user_id: null,
        sender_name: null,
      },
      student: { telegram_id: chatId, first_name: m.from.first_name, last_name: m.from.last_name ?? null },
    }),
  );
}

async function onEdit(env: Env, m: TgMessage, later: Later) {
  if (m.chat?.type !== "private" || !m.from) return;
  const content = parseContent(m);
  if (!content) return;
  const now = Date.now();
  const row = await env.DB.prepare(
    `UPDATE messages SET text = ?, caption = ?, extra = ?, edited_at = ?
     WHERE telegram_id = ? AND telegram_message_id = ? AND direction = 'in'
     RETURNING id, group_id`,
  )
    .bind(content.text, content.caption, content.extra, now, m.from.id, m.message_id)
    .first<{ id: number; group_id: number }>();
  if (row) {
    later(broadcast(env, row.group_id, { type: "edit", id: row.id, telegram_id: m.from.id, text: content.text, caption: content.caption, extra: content.extra, edited_at: now }));
  }
}

async function onCallback(env: Env, cq: NonNullable<TgUpdate["callback_query"]>, later: Later) {
  const match = /^g:(\d{1,12})$/.exec(cq.data ?? "");
  let answer = "Unknown action";
  if (match) {
    // Only groups the student already joined can be selected; otherwise a forged callback could join any group.
    const row = await env.DB.prepare(
      `UPDATE student_groups SET selected_at = ? WHERE telegram_id = ? AND group_id = ?
       RETURNING (SELECT name FROM groups WHERE id = group_id) AS name`,
    )
      .bind(Date.now(), cq.from.id, Number(match[1]))
      .first<{ name: string }>();
    answer = row ? TEXT.switched(row.name) : TEXT.notInGroup;
  }
  later(tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: answer }));
}
