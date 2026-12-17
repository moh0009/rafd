// Thin Telegram Bot API client. Never log the URL: it contains the bot token.

export class TelegramError extends Error {
  constructor(public method: string, public status: number, description: string) {
    super(`Telegram ${method} failed (${status}): ${description}`);
  }
}

export async function tg<T = unknown>(env: Env, method: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${env.TELEGRAM_API_BASE}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  if (!data.ok) throw new TelegramError(method, res.status, data.description ?? "unknown error");
  return data.result as T;
}

export function sendMessage(env: Env, chatId: number, text: string, extra: Record<string, unknown> = {}) {
  return tg<{ message_id: number }>(env, "sendMessage", { chat_id: chatId, text, ...extra });
}

/** getFile + download: two subrequests. Returns the raw Telegram response so the body can be streamed. */
export async function downloadFile(env: Env, fileId: string): Promise<Response> {
  const file = await tg<{ file_path?: string }>(env, "getFile", { file_id: fileId });
  if (!file.file_path) throw new TelegramError("getFile", 404, "no file_path (file larger than 20 MB?)");
  return fetch(`${env.TELEGRAM_API_BASE}/file/bot${env.TELEGRAM_BOT_TOKEN}/${file.file_path}`);
}
