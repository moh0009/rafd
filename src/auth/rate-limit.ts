const WINDOW_MS = 15 * 60 * 1000;

/** Fixed-window counter in D1. Returns false once `limit` attempts happened in the current window. */
export async function hitLimit(db: D1Database, key: string, limit: number): Promise<boolean> {
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO login_attempts (key, count, window_start) VALUES (?1, 1, ?2)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN window_start < ?2 - ?3 THEN 1 ELSE count + 1 END,
         window_start = CASE WHEN window_start < ?2 - ?3 THEN ?2 ELSE window_start END
       RETURNING count`,
    )
    .bind(key, now, WINDOW_MS)
    .first<{ count: number }>();
  return (row?.count ?? 0) <= limit;
}

export async function clearLimit(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM login_attempts WHERE key = ?").bind(key).run();
}
