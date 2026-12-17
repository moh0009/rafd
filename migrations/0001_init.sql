CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('superadmin', 'admin')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

-- id is the SHA-256 of the cookie token, so a database leak does not leak live sessions.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE group_members (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, group_id)
);

CREATE TABLE students (
  telegram_id INTEGER PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT,
  created_at INTEGER NOT NULL
);

-- last_message_at and in_count are denormalized so the conversation list never scans messages.
CREATE TABLE student_groups (
  telegram_id INTEGER NOT NULL REFERENCES students(telegram_id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  selected_at INTEGER NOT NULL,
  last_message_at INTEGER,
  in_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (telegram_id, group_id)
);
CREATE INDEX idx_student_groups_group ON student_groups(group_id, last_message_at);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  telegram_id INTEGER NOT NULL REFERENCES students(telegram_id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  text TEXT,
  media_type TEXT,
  file_id TEXT,
  file_unique_id TEXT,
  file_name TEXT,
  caption TEXT,
  telegram_message_id INTEGER,
  reply_to_id INTEGER,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  sender_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX idx_messages_conv ON messages(group_id, telegram_id, created_at);
-- Dedupes webhook retries and finds the row for edited_message.
CREATE UNIQUE INDEX idx_messages_tg ON messages(telegram_id, telegram_message_id) WHERE direction = 'in';

-- How many incoming messages each admin has seen per conversation; unread = in_count - read_count.
CREATE TABLE admin_reads (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  telegram_id INTEGER NOT NULL,
  read_count INTEGER NOT NULL,
  PRIMARY KEY (user_id, group_id, telegram_id)
);

CREATE TABLE login_attempts (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
