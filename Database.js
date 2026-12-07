const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const dbPath =
  process.env.DATABASE_PATH ||
  path.join(__dirname, "data", "malik_music.sqlite");

fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);

db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  joined_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS groups_list (
  chat_id TEXT PRIMARY KEY,
  title TEXT,
  added_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT,
  preview_url TEXT NOT NULL,
  duration INTEGER DEFAULT 30,
  requested_by TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_queue_chat_status
ON queue(chat_id, status, id);

CREATE TABLE IF NOT EXISTS controls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS banned_users (
  user_id TEXT PRIMARY KEY,
  reason TEXT,
  banned_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  actor_id TEXT,
  target_id TEXT,
  chat_id TEXT,
  details TEXT,
  created_at INTEGER NOT NULL
);
`);

module.exports = db;
