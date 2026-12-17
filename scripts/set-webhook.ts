export {};

// Usage: TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... npm run set-webhook -- https://<worker-host>
// Use the same secret you stored with `wrangler secret put TELEGRAM_WEBHOOK_SECRET`.
// Check delivery: TELEGRAM_BOT_TOKEN=... npm run set-webhook -- --info  (shows Telegram's last_error_message)
if (process.argv[2] === "--info") {
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.error("Usage: TELEGRAM_BOT_TOKEN=... npm run set-webhook -- --info");
    process.exit(1);
  }
  const info = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/getWebhookInfo`);
  console.log(await info.json());
  process.exit(0);
}
const base = process.argv[2];
const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
if (!base?.startsWith("https://") || !token || !secret) {
  console.error("Usage: TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... npm run set-webhook -- https://<worker-host>");
  process.exit(1);
}
if (!/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
  console.error("TELEGRAM_WEBHOOK_SECRET may only contain A-Z a-z 0-9 _ - (1-256 chars).");
  process.exit(1);
}

const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    url: `${base.replace(/\/$/, "")}/telegram/webhook`,
    secret_token: secret,
    allowed_updates: ["message", "edited_message", "callback_query"],
    max_connections: 10,
  }),
});
// Print Telegram's answer only; never the token.
console.log(await res.json());
