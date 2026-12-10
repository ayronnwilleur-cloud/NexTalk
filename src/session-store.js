const session = require('express-session');
const { DatabaseSync } = require('node:sqlite');

class SQLiteSessionStore extends session.Store {
  constructor(filename) {
    super();
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        sid TEXT PRIMARY KEY,
        sess TEXT NOT NULL,
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires);
    `);
    this.read = this.db.prepare('SELECT sess, expires FROM sessions WHERE sid = ?');
    this.write = this.db.prepare('INSERT INTO sessions (sid, sess, expires) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires = excluded.expires');
    this.remove = this.db.prepare('DELETE FROM sessions WHERE sid = ?');
    this.expire = this.db.prepare('DELETE FROM sessions WHERE expires <= ?');
    this.extend = this.db.prepare('UPDATE sessions SET expires = ? WHERE sid = ?');
  }

  get(sid, callback) {
    try {
      const row = this.read.get(sid);
      if (!row || row.expires <= Date.now()) {
        if (row) this.remove.run(sid);
        return callback(null, null);
      }
      callback(null, JSON.parse(row.sess));
    } catch (error) { callback(error); }
  }

  set(sid, value, callback = () => {}) {
    try {
      const expires = value.cookie?.expires ? new Date(value.cookie.expires).getTime() : Date.now() + 86400000;
      this.write.run(sid, JSON.stringify(value), expires);
      this.expire.run(Date.now());
      callback(null);
    } catch (error) { callback(error); }
  }

  touch(sid, value, callback = () => {}) {
    try {
      const expires = value.cookie?.expires ? new Date(value.cookie.expires).getTime() : Date.now() + 86400000;
      this.extend.run(expires, sid);
      callback(null);
    } catch (error) { callback(error); }
  }

  destroy(sid, callback = () => {}) {
    try { this.remove.run(sid); callback(null); }
    catch (error) { callback(error); }
  }

  clear(callback = () => {}) {
    try { this.db.exec('DELETE FROM sessions'); callback(null); }
    catch (error) { callback(error); }
  }
}

module.exports = SQLiteSessionStore;
