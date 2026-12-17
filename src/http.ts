export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** Reads a small JSON body; rejects other content types (part of CSRF defence) and oversized bodies. */
export async function readJson(req: Request, maxBytes = 16_384): Promise<Record<string, unknown>> {
  if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) throw new HttpError(415, "JSON body required");
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > maxBytes) throw new HttpError(413, "Body too large");
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, "Body too large");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object");
  return body as Record<string, unknown>;
}

export function str(body: Record<string, unknown>, key: string, min: number, max: number, pattern?: RegExp): string {
  const v = body[key];
  if (typeof v !== "string") throw new HttpError(400, `${key} must be a string`);
  const t = v.trim();
  if (t.length < min || t.length > max) throw new HttpError(400, `${key} must be ${min}-${max} characters`);
  if (pattern && !pattern.test(t)) throw new HttpError(400, `${key} has an invalid format`);
  return t;
}

export function int(v: unknown, name: string): number {
  const n = typeof v === "string" && /^-?\d{1,16}$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) throw new HttpError(400, `${name} must be an integer`);
  return n;
}
