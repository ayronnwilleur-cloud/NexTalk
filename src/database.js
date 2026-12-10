const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const directory = path.join(__dirname, '..', 'data');
fs.mkdirSync(directory, { recursive: true });
const db = new DatabaseSync(path.join(directory, 'nextalk.sqlite'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    avatar TEXT,
    status TEXT NOT NULL DEFAULT 'online' CHECK(status IN ('online','away','busy','offline')),
    invisible INTEGER NOT NULL DEFAULT 0 CHECK(invisible IN (0,1)),
    status_message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS friendships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    addressee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK(status IN ('pending','accepted')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(requester_id, addressee_id)
  );
  CREATE TABLE IF NOT EXISTS blocks (
    blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY(blocker_id, blocked_id)
  );
  CREATE TABLE IF NOT EXISTS communities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    icon TEXT,
    invite_code TEXT NOT NULL UNIQUE,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS memberships (
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','admin','member')),
    PRIMARY KEY(community_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    community_id INTEGER NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('text','voice')),
    description TEXT NOT NULL DEFAULT '',
    read_role TEXT NOT NULL DEFAULT 'member' CHECK(read_role IN ('member','admin','owner')),
    write_role TEXT NOT NULL DEFAULT 'member' CHECK(write_role IN ('member','admin','owner')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER REFERENCES channels(id) ON DELETE CASCADE,
    thread_key TEXT,
    sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content TEXT NOT NULL DEFAULT '',
    image TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK((channel_id IS NOT NULL AND thread_key IS NULL) OR (channel_id IS NULL AND thread_key IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS messages_channel_idx ON messages(channel_id, id);
  CREATE INDEX IF NOT EXISTS messages_thread_idx ON messages(thread_key, id);
`);

const channelColumns = new Set(db.prepare('PRAGMA table_info(channels)').all().map((column) => column.name));
if (!channelColumns.has('read_role')) db.exec("ALTER TABLE channels ADD COLUMN read_role TEXT NOT NULL DEFAULT 'member'");
if (!channelColumns.has('write_role')) db.exec("ALTER TABLE channels ADD COLUMN write_role TEXT NOT NULL DEFAULT 'member'");
const userColumns = new Set(db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
if (!userColumns.has('invisible')) db.exec('ALTER TABLE users ADD COLUMN invisible INTEGER NOT NULL DEFAULT 0');

module.exports = db;
