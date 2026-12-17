// Dashboard client. All user-provided text goes through textContent (via el()), never innerHTML.
"use strict";

const $ = (sel) => document.querySelector(sel);

/** Creates an element. Children are nodes or strings; strings become text nodes, so they are never parsed as HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "class") node.className = v;
    else if (k.includes("-")) node.setAttribute(k, v);
    else node[k] = v;
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method ?? "GET",
    headers: opts.raw ? { "content-type": "application/octet-stream" } : opts.body ? { "content-type": "application/json" } : {},
    body: opts.raw ?? (opts.body ? JSON.stringify(opts.body) : undefined),
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/api/login") showLogin();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

const state = { me: null, groupId: null, studentId: null, students: new Map(), oldest: null, hasMore: false, replyTo: null, ws: null, wsRetry: 0 };

const fmtTime = (ms) => {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString([], { day: "numeric", month: "short" });
};
/** Up to two initials for an avatar; Arabic names give one letter, which reads better. */
const initials = (name) => {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  if (/[\u0600-\u06FF]/.test(parts[0])) return parts[0][0];
  return (parts[0][0] + (parts[1]?.[0] ?? "")).toUpperCase();
};
const fullName = (s) => [s.first_name, s.last_name].filter(Boolean).join(" ");

// ---------- login ----------
function showLogin() {
  state.ws?.close();
  $("#app").hidden = true;
  $("#login").hidden = false;
}

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $("#login-error").textContent = "";
  try {
    await api("/api/login", { method: "POST", body: { username: f.get("username"), password: f.get("password") } });
    e.target.reset();
    await start();
  } catch (err) {
    $("#login-error").textContent = err.message;
  }
});

$("#logout").addEventListener("click", async () => {
  await api("/api/logout", { method: "POST" }).catch(() => {});
  showLogin();
});

// ---------- groups & students ----------
async function start() {
  try {
    state.me = (await api("/api/me")).user;
  } catch {
    return showLogin();
  }
  $("#login").hidden = true;
  $("#app").hidden = false;
  $("#whoami").textContent = state.me.username;
  $("#myrole").textContent = state.me.role === "superadmin" ? "Superadmin" : "Admin";
  $("#me-avatar").textContent = initials(state.me.username);
  $("#admin-nav").hidden = state.me.role !== "superadmin";
  const { groups } = await api("/api/groups");
  state.groups = new Map(groups.map((g) => [g.id, g]));
  $("#groups").replaceChildren(
    ...groups.map((g) =>
      el("button", { type: "button", class: "nl", "data-id": g.id, "data-initial": initials(g.name), title: g.name, onclick: () => selectGroup(g.id) },
        el("span", { dir: "auto", textContent: g.name }),
        el("span", { class: "code", textContent: g.code }),
      ),
    ),
  );
  const keep = groups.some((g) => g.id === state.groupId) ? state.groupId : groups[0]?.id;
  if (keep) selectGroup(keep);
  else {
    $("#group-title").textContent = "No groups yet";
    $("#students").replaceChildren(el("p", { class: "empty", textContent: "You are not assigned to any group yet. Ask a superadmin to add you." }));
  }
}

async function selectGroup(id) {
  state.groupId = id;
  state.studentId = null;
  $("#group-title").textContent = state.groups?.get(id)?.name ?? "";
  showAdmin(false);
  closeChat();
  $("#students").replaceChildren();
  connect();
  await loadStudents();
}

async function loadStudents() {
  const { students } = await api(`/api/groups/${state.groupId}/students`);
  state.students = new Map(students.map((s) => [s.telegram_id, s]));
  renderStudents();
}

function renderStudents() {
  const list = [...state.students.values()].sort((a, b) => (b.last_message_at ?? 0) - (a.last_message_at ?? 0));
  if (!list.length) {
    $("#students").replaceChildren(el("p", { class: "empty", textContent: "No students yet. Share this group's t.me link to get started." }));
    return;
  }
  $("#students").replaceChildren(
    ...list.map((s) =>
      el(
        "button",
        { type: "button", class: `srow${s.telegram_id === state.studentId ? " active" : ""}`, onclick: () => openStudent(s.telegram_id) },
        el("span", { class: "av", textContent: initials(fullName(s)) }),
        el("span", { class: "sinfo" }, el("span", { class: "sn", dir: "auto", textContent: fullName(s) }), el("span", { class: "st", textContent: fmtTime(s.last_message_at) })),
        s.unread > 0 ? el("span", { class: "badge", textContent: String(s.unread), "aria-label": `${s.unread} unread` }) : null,
      ),
    ),
  );
}

/** Empties the conversation pane (and, on phones, goes back to the student list). */
function closeChat() {
  stopRecording(false);
  state.studentId = null;
  $(".app").classList.remove("in-chat");
  $("#history").replaceChildren();
  $("#reply-form").hidden = true;
  $("#chat-avatar").hidden = true;
  $("#chat-head").textContent = "Select a student";
  $("#chat-sub").textContent = "";
  renderStudents();
}
$("#back").addEventListener("click", closeChat);

// ---------- chat ----------
async function openStudent(tid) {
  stopRecording(false);
  state.studentId = tid;
  const s = state.students.get(tid);
  if (s) s.unread = 0;
  renderStudents();
  setReplyTo(null);
  $("#chat-head").textContent = s ? fullName(s) : String(tid);
  $("#chat-avatar").textContent = initials(s ? fullName(s) : "?");
  $("#chat-avatar").hidden = false;
  $("#chat-sub").textContent = state.groups?.get(state.groupId)?.name ?? "";
  $(".app").classList.add("in-chat");
  $("#reply-form").hidden = false;
  $("#history").replaceChildren();
  state.oldest = null;
  await loadMore();
  $("#history").scrollTop = $("#history").scrollHeight;
}

async function loadMore() {
  const q = state.oldest ? `?before=${state.oldest}` : "";
  const tid = state.studentId;
  const { messages, has_more } = await api(`/api/groups/${state.groupId}/students/${tid}/messages${q}`);
  if (tid !== state.studentId) return;
  const h = $("#history");
  h.querySelector(".load-more")?.remove();
  const prevHeight = h.scrollHeight;
  // API returns newest first; prepend in chronological order.
  h.prepend(...messages.reverse().map(renderMessage));
  if (has_more) h.prepend(el("button", { class: "load-more", textContent: "Load older messages", onclick: loadMore }));
  if (messages.length) state.oldest = messages[0].id;
  h.scrollTop += h.scrollHeight - prevHeight;
}

function mediaNode(m) {
  if (!m.media_type) return null;
  const src = `/api/groups/${m.group_id}/media/${m.id}`;
  if (m.media_type === "photo" || m.media_type === "sticker") return el("img", { src, alt: m.media_type, loading: "lazy" });
  // Images sent "as a file" (same list as the server's IMAGE_DOCS); click opens full size.
  if (m.media_type === "document" && /\.(png|jpe?g|gif|webp)$/i.test(m.file_name ?? ""))
    return el("a", { href: src, target: "_blank", rel: "noopener" }, el("img", { src, alt: m.file_name, loading: "lazy" }));
  if (m.media_type === "video") return el("video", { src, controls: true, preload: "none" });
  if (m.media_type === "animation") return el("video", { src, autoplay: true, loop: true, muted: true, playsInline: true });
  if (m.media_type === "video_note") return el("video", { src, class: "round", controls: true, preload: "none" });
  if (m.media_type === "voice" || m.media_type === "audio") return el("div", {}, el("audio", { src, controls: true, preload: "none" }), m.file_name ? el("div", { textContent: m.file_name }) : null);
  return el("a", { href: src, textContent: `📎 ${m.file_name ?? m.media_type}` });
}

const DATA_TYPES = ["location", "venue", "contact", "poll", "dice"];

/** Location, venue, contact, poll and dice are stored as JSON in `extra`. */
function dataNode(m) {
  let x = null;
  try {
    x = JSON.parse(m.extra ?? "null");
  } catch {}
  if (!x) return el("div", { class: "text", textContent: m.text ?? m.media_type });
  if (m.media_type === "location" || m.media_type === "venue") {
    const lat = Number(x.latitude), lon = Number(x.longitude);
    return el(
      "div",
      { class: "text" },
      m.media_type === "venue" ? el("div", { textContent: `📍 ${x.title} — ${x.address}` }) : "📍 ",
      el("a", { href: `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`, target: "_blank", rel: "noopener noreferrer", textContent: `${lat.toFixed(5)}, ${lon.toFixed(5)}` }),
    );
  }
  if (m.media_type === "contact") return el("div", { class: "text", dir: "auto", textContent: `👤 ${[x.first_name, x.last_name].filter(Boolean).join(" ")}  ${x.phone_number}` });
  if (m.media_type === "poll")
    return el("div", { class: "text" }, el("strong", { textContent: `📊 ${x.question}` }), el("ul", {}, ...(x.options ?? []).map((o) => el("li", { textContent: `${o.text} (${o.voter_count})` }))));
  if (m.media_type === "dice") return el("div", { class: "text" }, el("span", { class: "dice", textContent: x.emoji }), ` ${x.value}`);
  return null;
}

function renderMessage(m) {
  const isData = DATA_TYPES.includes(m.media_type);
  const body = isData ? null : m.media_type ? m.caption : m.text;
  return el(
    "div",
    { class: `msg ${m.direction}`, id: `m${m.id}` },
    m.direction === "out" ? el("div", { class: "sender", textContent: m.sender_name ?? "admin (deleted)" }) : null,
    m.reply_to_id ? el("div", { class: "quote", textContent: `↩ reply to message #${m.reply_to_id}` }) : null,
    isData ? dataNode(m) : mediaNode(m),
    m.media_type === "sticker" && m.text ? el("div", { textContent: m.text }) : null,
    body ? el("div", { class: "text", dir: "auto", textContent: body }) : null,
    el(
      "div",
      { class: "meta" },
      el("span", { textContent: fmtTime(m.created_at) }),
      m.edited_at ? el("span", { textContent: "edited" }) : null,
      m.direction === "in" ? el("button", { type: "button", textContent: "Reply", onclick: () => setReplyTo(m) }) : null,
    ),
  );
}

function setReplyTo(m) {
  state.replyTo = m ? m.id : null;
  $("#reply-to").hidden = !m;
  $("#reply-to span").textContent = m ? `Replying to: ${(m.text ?? m.caption ?? m.media_type ?? "").slice(0, 80)}` : "";
}
$("#reply-cancel").addEventListener("click", () => setReplyTo(null));

function guessType(f) {
  const t = f.type;
  if (t === "image/gif") return "animation";
  if (t === "image/webp") return "sticker";
  if (t.startsWith("image/")) return f.size <= 10 * 1024 * 1024 ? "photo" : "document";
  if (t.startsWith("video/")) return "video";
  if (t === "audio/ogg") return "voice";
  if (t.startsWith("audio/")) return "audio";
  return "document";
}

$("#file").addEventListener("change", (e) => {
  const f = e.target.files[0];
  $("#attach-row").hidden = !f;
  if (!f) return;
  if (f.size > 50 * 1024 * 1024) {
    alert("Telegram bots can only send files up to 50 MB.");
    return clearFile();
  }
  $("#attach-name").textContent = f.name;
  $("#attach-type").value = guessType(f);
});
function clearFile() {
  $("#file").value = "";
  $("#attach-row").hidden = true;
}
$("#attach-clear").addEventListener("click", clearFile);

const messagesUrl = () => `/api/groups/${state.groupId}/students/${state.studentId}`;

/** Sends one JSON message kind; the sent message comes back through the WebSocket broadcast. */
async function sendJson(body) {
  await api(`${messagesUrl()}/messages`, { method: "POST", body: { ...body, reply_to: state.replyTo } });
  setReplyTo(null);
}

$("#reply-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const text = form.text.value.trim();
  const file = $("#file").files[0];
  if (!text && !file) return;
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    if (file) {
      const q = new URLSearchParams({ type: $("#attach-type").value, filename: file.name, caption: text });
      if (state.replyTo) q.set("reply_to", state.replyTo);
      button.querySelector("span").textContent = "Uploading…";
      await api(`${messagesUrl()}/upload?${q}`, { method: "POST", raw: file });
      clearFile();
      setReplyTo(null);
    } else {
      await sendJson({ kind: "text", text });
    }
    form.text.value = "";
  } catch (err) {
    alert(err.message);
  } finally {
    button.disabled = false;
    button.querySelector("span").textContent = "Send";
  }
});

// ---------- voice messages ----------
// Telegram voice needs Ogg/Opus, MP3 or M4A. Firefox records Ogg; Chrome records WebM, which we
// repackage to Ogg in the browser (no re-encoding); Safari records MP4/AAC, sent as M4A.
const REC_TYPES = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/mp4"];
const rec = { recorder: null, chunks: [], timer: null, started: 0, send: false };

function stopRecording(send) {
  rec.send = send;
  rec.recorder?.state === "recording" && rec.recorder.stop();
}

$("#rec").addEventListener("click", async () => {
  if (rec.recorder) return stopRecording(false);
  const mimeType = REC_TYPES.find((t) => window.MediaRecorder?.isTypeSupported(t));
  if (!mimeType) return alert("This browser cannot record audio.");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    return alert("Microphone access was blocked. Allow it in the browser's site settings to record.");
  }
  const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32000 });
  Object.assign(rec, { recorder, chunks: [], started: Date.now(), send: false });
  recorder.ondataavailable = (e) => e.data.size && rec.chunks.push(e.data);
  recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    clearInterval(rec.timer);
    $("#rec-row").hidden = true;
    $("#rec").classList.remove("on");
    const { chunks, send } = rec;
    rec.recorder = null;
    if (send) await sendVoice(new Blob(chunks, { type: mimeType }), mimeType).catch((err) => alert(err.message));
  };
  recorder.start(1000);
  $("#rec").classList.add("on");
  $("#rec-row").hidden = false;
  $("#rec-time").textContent = "0:00";
  rec.timer = setInterval(() => {
    const s = Math.floor((Date.now() - rec.started) / 1000);
    $("#rec-time").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }, 500);
});
$("#rec-cancel").addEventListener("click", () => stopRecording(false));
$("#rec-send").addEventListener("click", () => stopRecording(true));

async function sendVoice(blob, mimeType) {
  let body = blob;
  let filename = "voice.ogg";
  if (mimeType.startsWith("audio/webm")) {
    const { webmToOgg } = await import("/webm-to-ogg.js");
    body = new Blob([webmToOgg(new Uint8Array(await blob.arrayBuffer()))], { type: "audio/ogg" });
  } else if (mimeType.startsWith("audio/mp4")) filename = "voice.m4a";
  const q = new URLSearchParams({ type: "voice", filename });
  if (state.replyTo) q.set("reply_to", state.replyTo);
  await api(`${messagesUrl()}/upload?${q}`, { method: "POST", raw: body });
  setReplyTo(null);
}

$("#more").addEventListener("change", async (e) => {
  const kind = e.target.value;
  e.target.value = "";
  try {
    if (kind === "location") {
      const input = prompt("Latitude, longitude (e.g. 24.7136, 46.6753)");
      if (!input) return;
      const [latitude, longitude] = input.split(",").map((v) => Number(v.trim()));
      await sendJson({ kind, latitude, longitude });
    } else if (kind === "contact") {
      const first_name = prompt("Contact first name");
      if (!first_name) return;
      const phone_number = prompt("Phone number");
      if (!phone_number) return;
      await sendJson({ kind, first_name, last_name: prompt("Last name (optional)") ?? "", phone_number });
    } else if (kind === "poll") {
      const question = prompt("Poll question");
      if (!question) return;
      const options = (prompt("Options, separated by |  (2-12)") ?? "").split("|").map((o) => o.trim()).filter(Boolean);
      await sendJson({ kind, question, options });
    } else if (kind === "dice") {
      await sendJson({ kind, emoji: prompt("Emoji: 🎲 🎯 🏀 ⚽ 🎳 🎰", "🎲") ?? "🎲" });
    }
  } catch (err) {
    alert(err.message);
  }
});

// ---------- realtime ----------
function connect() {
  state.ws?.close();
  const groupId = state.groupId;
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/groups/${groupId}/ws`);
  state.ws = ws;
  let ping;
  ws.onopen = () => {
    state.wsRetry = 0;
    $("#live").textContent = "live";
    $("#live").classList.add("on");
    ping = setInterval(() => ws.send("ping"), 30000);
  };
  ws.onmessage = (e) => {
    if (e.data === "pong") return;
    onEvent(JSON.parse(e.data));
  };
  ws.onclose = (e) => {
    clearInterval(ping);
    if (state.ws !== ws) return;
    $("#live").textContent = "offline";
    $("#live").classList.remove("on");
    if (e.code === 4403 || e.code === 4404) return start(); // access revoked or group deleted
    // Reconnect with backoff; refresh the list once to catch anything missed while offline.
    const delay = Math.min(30000, 1000 * 2 ** state.wsRetry++);
    setTimeout(() => {
      if (state.ws === ws && state.groupId === groupId) {
        connect();
        loadStudents().catch(() => {});
      }
    }, delay);
  };
}

function onEvent(ev) {
  if (ev.type === "message") {
    const m = ev.message;
    let s = state.students.get(m.telegram_id);
    if (!s && ev.student) state.students.set(m.telegram_id, (s = { ...ev.student, unread: 0, last_message_at: null }));
    if (s) {
      s.last_message_at = m.created_at;
      if (m.direction === "in" && m.telegram_id !== state.studentId) s.unread = (s.unread ?? 0) + 1;
    }
    renderStudents();
    if (m.telegram_id === state.studentId && !document.getElementById(`m${m.id}`)) {
      const h = $("#history");
      const atBottom = h.scrollHeight - h.scrollTop - h.clientHeight < 40;
      h.append(renderMessage(m));
      if (atBottom || m.direction === "out") h.scrollTop = h.scrollHeight;
      // Keep the server-side read marker in step while the chat is open.
      if (m.direction === "in") api(`/api/groups/${state.groupId}/students/${state.studentId}/read`, { method: "POST", body: {} }).catch(() => {});
    }
  } else if (ev.type === "edit") {
    const node = document.getElementById(`m${ev.id}`);
    const t = node?.querySelector(".text");
    if (t) t.textContent = ev.caption ?? ev.text ?? "";
    if (node && !node.querySelector(".meta .edited")) node.querySelector(".meta").append(el("span", { class: "edited", textContent: "edited" }));
  }
}

// ---------- superadmin ----------
/** The admin panel takes the place of the student list and chat while open. */
function showAdmin(open) {
  $("#admin").hidden = !open;
  $(".app").classList.toggle("admin-open", open);
  $("#admin-toggle").classList.toggle("on", open);
  for (const b of $("#groups").children) b.classList.toggle("on", !open && Number(b.dataset.id) === state.groupId);
}
$("#admin-close").addEventListener("click", () => showAdmin(false));
$("#admin-toggle").addEventListener("click", async () => {
  showAdmin($("#admin").hidden);
  if (!$("#admin").hidden) await loadAdmin();
});

async function adminAction(fn) {
  $("#admin-error").textContent = "";
  try {
    await fn();
    await loadAdmin();
  } catch (err) {
    $("#admin-error").textContent = err.message;
  }
}

$("#new-user").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  adminAction(async () => {
    await api("/api/admin/users", { method: "POST", body: Object.fromEntries(f) });
    e.target.reset();
  });
});

$("#new-group").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  adminAction(async () => {
    await api("/api/admin/groups", { method: "POST", body: Object.fromEntries(f) });
    e.target.reset();
    await start();
  });
});

async function loadAdmin() {
  const [{ users, members }, { groups }] = await Promise.all([api("/api/admin/users"), api("/api/admin/groups")]);
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  $("#groups-table tbody").replaceChildren(
    ...groups.map((g) => {
      const name = el("input", { value: g.name, maxLength: 100, "aria-label": "Group name" });
      const code = el("input", { value: g.code, maxLength: 64, pattern: "[A-Za-z0-9_\\-]{1,64}", "aria-label": "Deep-link code" });
      return el(
        "tr",
        {},
        el("td", {}, name),
        el("td", {}, code),
        el(
          "td",
          {},
          el("button", {
            textContent: "Save",
            onclick: () =>
              adminAction(async () => {
                if (code.value !== g.code && !confirm(`Changing the code breaks the old link t.me/…?start=${g.code}. Continue?`)) return;
                await api(`/api/admin/groups/${g.id}`, { method: "PATCH", body: { name: name.value, code: code.value } });
                await start();
              }),
          }),
          " ",
          el("button", {
            textContent: "Delete",
            onclick: () =>
              adminAction(async () => {
                if (!confirm(`Delete group "${g.name}" and ALL its messages? This cannot be undone.`)) return;
                await api(`/api/admin/groups/${g.id}`, { method: "DELETE" });
                await start();
              }),
          }),
        ),
      );
    }),
  );
  $("#users tbody").replaceChildren(
    ...users.map((u) => {
      const mine = members.filter((m) => m.user_id === u.id);
      const add = el("select", {}, el("option", { value: "", textContent: "+ add to group" }), ...groups.filter((g) => !mine.some((m) => m.group_id === g.id)).map((g) => el("option", { value: g.id, textContent: g.name })));
      add.addEventListener("change", () => add.value && adminAction(() => api(`/api/groups/${add.value}/members`, { method: "POST", body: { user_id: u.id } })));
      return el(
        "tr",
        {},
        el("td", { textContent: u.username }),
        el("td", { textContent: u.role }),
        el(
          "td",
          {},
          el("button", {
            textContent: u.active ? "Active – deactivate" : "Inactive – activate",
            disabled: u.id === state.me.id,
            onclick: () => adminAction(() => api(`/api/admin/users/${u.id}/active`, { method: "POST", body: { active: !u.active } })),
          }),
        ),
        el(
          "td",
          {},
          ...mine.map((m) =>
            el(
              "span",
              { class: "chipx" },
              groupName.get(m.group_id) ?? `#${m.group_id}`,
              el("button", { textContent: "×", "aria-label": "remove", onclick: () => adminAction(() => api(`/api/groups/${m.group_id}/members/${u.id}`, { method: "DELETE" })) }),
            ),
          ),
          add,
        ),
      );
    }),
  );
}

start();
