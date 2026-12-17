// Pure parsing of Telegram messages into what we store. Unit-tested in tests/webhook.test.ts.
// Used for incoming student messages and for the Message objects Telegram returns after we send.

export const FILE_TYPES = ["photo", "document", "voice", "audio", "video", "animation", "sticker", "video_note"] as const;
export const DATA_TYPES = ["location", "venue", "contact", "poll", "dice"] as const;
export type FileType = (typeof FILE_TYPES)[number];
export type MediaType = FileType | (typeof DATA_TYPES)[number];

export interface ParsedContent {
  text: string | null;
  media_type: MediaType | null;
  file_id: string | null;
  file_unique_id: string | null;
  file_name: string | null;
  caption: string | null;
  /** JSON for location/venue/contact/poll/dice. */
  extra: string | null;
}

interface TgFile {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
}
interface TgLocation {
  latitude: number;
  longitude: number;
}

export interface TgMessage {
  message_id: number;
  date: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot: boolean; first_name: string; last_name?: string };
  text?: string;
  caption?: string;
  photo?: TgFile[];
  document?: TgFile;
  voice?: TgFile;
  audio?: TgFile;
  video?: TgFile;
  animation?: TgFile;
  video_note?: TgFile;
  sticker?: TgFile & { emoji?: string };
  location?: TgLocation;
  venue?: { location: TgLocation; title: string; address: string };
  contact?: { phone_number: string; first_name: string; last_name?: string };
  poll?: { question: string; options: { text: string; voter_count: number }[] };
  dice?: { emoji: string; value: number };
  reply_to_message?: { message_id: number };
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: { id: string; from: { id: number; first_name: string; last_name?: string }; data?: string };
}

// Order matters: an animation message also carries `document`, so animation must be checked first.
const FILE_ORDER: FileType[] = ["animation", "photo", "video", "video_note", "voice", "audio", "sticker", "document"];

const EMPTY: ParsedContent = { text: null, media_type: null, file_id: null, file_unique_id: null, file_name: null, caption: null, extra: null };
const s = (v: unknown, max = 4096) => (typeof v === "string" ? v.slice(0, max) : "");
const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Returns null for unsupported message types. */
export function parseContent(m: TgMessage): ParsedContent | null {
  const caption = typeof m.caption === "string" ? m.caption : null;
  for (const key of FILE_ORDER) {
    const raw = m[key];
    if (!raw) continue;
    // photo is an array of sizes, smallest first; keep the largest.
    const f = (Array.isArray(raw) ? raw[raw.length - 1] : raw) as TgFile | undefined;
    if (!f || typeof f.file_id !== "string" || typeof f.file_unique_id !== "string") return null;
    return {
      ...EMPTY,
      text: key === "sticker" ? (m.sticker?.emoji ?? null) : null,
      media_type: key,
      file_id: f.file_id,
      file_unique_id: f.file_unique_id,
      file_name: typeof f.file_name === "string" ? f.file_name.slice(0, 255) : null,
      caption,
    };
  }
  // venue also carries `location`, so check it first. `text` holds a short readable summary.
  if (m.venue) {
    const v = { latitude: n(m.venue.location?.latitude), longitude: n(m.venue.location?.longitude), title: s(m.venue.title, 256), address: s(m.venue.address, 256) };
    return { ...EMPTY, media_type: "venue", text: `📍 ${v.title}, ${v.address}`, extra: JSON.stringify(v) };
  }
  if (m.location) {
    const v = { latitude: n(m.location.latitude), longitude: n(m.location.longitude) };
    return { ...EMPTY, media_type: "location", text: "📍 Location", extra: JSON.stringify(v) };
  }
  if (m.contact) {
    const v = { phone_number: s(m.contact.phone_number, 32), first_name: s(m.contact.first_name, 64), last_name: s(m.contact.last_name, 64) };
    return { ...EMPTY, media_type: "contact", text: `👤 ${[v.first_name, v.last_name].filter(Boolean).join(" ")} ${v.phone_number}`, extra: JSON.stringify(v) };
  }
  if (m.poll) {
    const options = Array.isArray(m.poll.options) ? m.poll.options.slice(0, 12).map((o) => ({ text: s(o.text, 100), voter_count: n(o.voter_count) })) : [];
    return { ...EMPTY, media_type: "poll", text: `📊 ${s(m.poll.question, 300)}`, extra: JSON.stringify({ question: s(m.poll.question, 300), options }) };
  }
  if (m.dice) {
    const v = { emoji: s(m.dice.emoji, 8), value: n(m.dice.value) };
    return { ...EMPTY, media_type: "dice", text: `${v.emoji} ${v.value}`, extra: JSON.stringify(v) };
  }
  if (typeof m.text === "string") return { ...EMPTY, text: m.text };
  return null;
}

/** Group codes in deep links: Telegram allows A-Z a-z 0-9 _ - up to 64 chars. */
export const GROUP_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Parses "/start CODE", "/group CODE", "/group@MyBot" etc. Returns null when text is not a command. */
export function parseCommand(text: string): { cmd: string; arg: string } | null {
  const m = /^\/([a-z]+)(?:@\w+)?(?:\s+(\S+))?\s*$/i.exec(text.trim());
  return m ? { cmd: m[1]!.toLowerCase(), arg: m[2] ?? "" } : null;
}
