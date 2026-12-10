const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');
const fs = require('node:fs');
const SQLiteSessionStore = require('./src/session-store');
const db = require('./src/database');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET must be set in production.');
}
function getSessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const filename = path.join(__dirname, 'data', 'session-secret');
  try { return fs.readFileSync(filename, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(filename, secret, { flag: 'wx', mode: 0o600 });
    return secret;
  }
}
const sessionMiddleware = session({
  store: new SQLiteSessionStore(path.join(__dirname, 'data', 'sessions.sqlite')),
  secret: getSessionSecret(),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 1000 * 60 * 60 * 24 * 14 }
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'], connectSrc: ["'self'", 'ws:', 'wss:'],
      mediaSrc: ["'self'", 'blob:'], objectSrc: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"]
    }
  }
}));
app.use(express.json({ limit: '2mb' }));
app.use(sessionMiddleware);
app.use(express.static(path.join(__dirname, 'public')));
io.engine.use(sessionMiddleware);

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
const userById = db.prepare('SELECT id, username, avatar, status, status_message, invisible FROM users WHERE id = ?');
const cleanUser = (user) => user && ({ id: user.id, username: user.username, avatar: user.avatar, status: user.status, statusMessage: user.status_message });
const validName = (name) => typeof name === 'string' && /^[a-zA-Z0-9_]{3,24}$/.test(name);
const validText = (text, max = 2000) => typeof text === 'string' && text.trim().length > 0 && text.length <= max;
const fail = (res, status, message) => res.status(status).json({ error: message });

function requireAuth(req, res, next) {
  if (!req.session.userId || !userById.get(req.session.userId)) return fail(res, 401, 'Please sign in first.');
  next();
}

function isMember(communityId, userId) {
  return Boolean(db.prepare('SELECT 1 FROM memberships WHERE community_id = ? AND user_id = ?').get(communityId, userId));
}

function canAccessChannel(channel, userId, permission = 'read_role') {
  const member = db.prepare('SELECT role FROM memberships WHERE community_id = ? AND user_id = ?').get(channel.community_id, userId);
  const rank = { member: 0, admin: 1, owner: 2 };
  return Boolean(member && rank[member.role] >= rank[channel[permission]]);
}

function refreshChannelSubscriptions(communityId) {
  const channels = db.prepare('SELECT * FROM channels WHERE community_id = ?').all(communityId);
  for (const socket of io.sockets.sockets.values()) {
    const userId = socket.request.session.userId;
    for (const channel of channels) {
      const room = `${channel.type === 'voice' ? 'voice' : 'channel'}:${channel.id}`;
      if (channel.type === 'voice') {
        if (socket.rooms.has(room) && !canAccessChannel(channel, userId, 'write_role')) {
          socket.to(room).emit('voice-peer-left', { socketId: socket.id, userId });
          socket.leave(room);
          socket.emit('voice-revoked');
        }
      } else if (canAccessChannel(channel, userId, 'read_role')) socket.join(room);
      else socket.leave(room);
    }
  }
}

function isFriend(a, b) {
  return Boolean(db.prepare("SELECT 1 FROM friendships WHERE status = 'accepted' AND ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))").get(a, b, b, a));
}

function roomForDm(a, b) {
  return `dm:${[Number(a), Number(b)].sort((x, y) => x - y).join(':')}`;
}

function messageRow(row) {
  return row && ({
    id: row.id, content: row.content, createdAt: row.created_at, author: cleanUser(row),
    image: row.image || null
  });
}

app.get('/api/me', (req, res) => {
  res.json({ user: cleanUser(req.session.userId ? userById.get(req.session.userId) : null) });
});

app.post('/api/register', authLimiter, (req, res) => {
  const { username, password } = req.body || {};
  if (!validName(username)) return fail(res, 400, 'Username must be 3–24 letters, numbers, or underscores.');
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) return fail(res, 400, 'Password must be between 8 and 128 characters.');
  if (db.prepare('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE').get(username)) return fail(res, 409, 'That username is already taken.');
  const result = db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(username, bcrypt.hashSync(password, 12));
  const userId = Number(result.lastInsertRowid);
  req.session.regenerate((error) => {
    if (error) return fail(res, 500, 'Could not create a secure session.');
    req.session.userId = userId;
    res.status(201).json({ user: cleanUser(userById.get(userId)) });
  });
});

app.post('/api/login', authLimiter, (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string') return fail(res, 400, 'Enter your username and password.');
  const user = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) return fail(res, 401, 'Incorrect username or password.');
  req.session.regenerate((error) => {
    if (error) return fail(res, 500, 'Could not create a secure session.');
    req.session.userId = user.id;
    res.json({ user: cleanUser(user) });
  });
});

app.post('/api/logout', requireAuth, (req, res) => req.session.destroy((error) => {
  if (error) return fail(res, 500, 'Could not sign out.');
  res.clearCookie('connect.sid');
  res.json({ ok: true });
}));

app.get('/api/users/:id', requireAuth, (req, res) => {
  const user = userById.get(Number(req.params.id));
  if (!user) return fail(res, 404, 'User not found.');
  res.json({ user: cleanUser(user) });
});

app.patch('/api/profile', requireAuth, (req, res) => {
  const { username, status, statusMessage, avatar } = req.body || {};
  const current = userById.get(req.session.userId);
  const nextName = username === undefined ? current.username : (typeof username === 'string' ? username.trim() : '');
  if (!validName(nextName)) return fail(res, 400, 'Username must be 3–24 letters, numbers, or underscores.');
  if (db.prepare('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE AND id != ?').get(nextName, req.session.userId)) return fail(res, 409, 'That username is already taken.');
  if (status !== undefined && !['online', 'away', 'busy', 'offline'].includes(status)) return fail(res, 400, 'Choose a valid status.');
  if (statusMessage !== undefined && (typeof statusMessage !== 'string' || statusMessage.length > 80)) return fail(res, 400, 'Status messages are limited to 80 characters.');
  if (avatar !== undefined && (typeof avatar !== 'string' || avatar.length > 350000 || !/^data:image\/(png|jpeg|gif|webp);base64,/.test(avatar))) return fail(res, 400, 'Choose a valid image under 256 KB.');
  const nextStatus = status ?? current.status;
  const invisible = status === undefined ? current.invisible : Number(status === 'offline');
  db.prepare('UPDATE users SET username = ?, status = ?, status_message = ?, avatar = ?, invisible = ? WHERE id = ?')
    .run(nextName, nextStatus, statusMessage ?? current.status_message, avatar ?? current.avatar, invisible, req.session.userId);
  const user = cleanUser(userById.get(req.session.userId));
  io.emit('presence', user);
  res.json({ user });
});

app.get('/api/friends', requireAuth, (req, res) => {
  const id = req.session.userId;
  const requests = db.prepare("SELECT u.id, u.username, u.avatar, u.status, u.status_message, f.id AS friendship_id FROM friendships f JOIN users u ON u.id = f.requester_id WHERE f.addressee_id = ? AND f.status = 'pending' ORDER BY f.created_at").all(id).map((u) => ({ ...cleanUser(u), friendshipId: u.friendship_id }));
  const friends = db.prepare("SELECT u.id, u.username, u.avatar, u.status, u.status_message FROM friendships f JOIN users u ON u.id = CASE WHEN f.requester_id = ? THEN f.addressee_id ELSE f.requester_id END WHERE (f.requester_id = ? OR f.addressee_id = ?) AND f.status = 'accepted' AND u.id != ? ORDER BY u.username COLLATE NOCASE").all(id, id, id, id).map(cleanUser);
  const outgoing = db.prepare("SELECT u.id, u.username, u.avatar, u.status, u.status_message FROM friendships f JOIN users u ON u.id = f.addressee_id WHERE f.requester_id = ? AND f.status = 'pending'").all(id).map(cleanUser);
  res.json({ friends, requests, outgoing });
});

app.post('/api/friends/request', requireAuth, (req, res) => {
  const username = req.body?.username;
  if (typeof username !== 'string' || !username.trim()) return fail(res, 400, 'Enter a username.');
  const target = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(username.trim());
  if (!target) return fail(res, 404, 'No user found with that name.');
  if (target.id === req.session.userId) return fail(res, 400, 'You cannot add yourself.');
  if (db.prepare('SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)').get(req.session.userId, target.id, target.id, req.session.userId)) return fail(res, 403, 'Friend requests are unavailable for this user.');
  const existing = db.prepare('SELECT * FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)').get(req.session.userId, target.id, target.id, req.session.userId);
  if (existing) return fail(res, 409, existing.status === 'accepted' ? 'You are already friends.' : 'A request already exists.');
  db.prepare("INSERT INTO friendships (requester_id, addressee_id, status) VALUES (?, ?, 'pending')").run(req.session.userId, target.id);
  res.status(201).json({ ok: true });
});

app.post('/api/friends/:id/respond', requireAuth, (req, res) => {
  const request = db.prepare("SELECT * FROM friendships WHERE id = ? AND addressee_id = ? AND status = 'pending'").get(Number(req.params.id), req.session.userId);
  if (!request) return fail(res, 404, 'Friend request not found.');
  if (!['accept', 'decline'].includes(req.body?.action)) return fail(res, 400, 'Choose accept or decline.');
  if (req.body.action === 'accept') db.prepare("UPDATE friendships SET status = 'accepted' WHERE id = ?").run(request.id);
  else db.prepare('DELETE FROM friendships WHERE id = ?').run(request.id);
  res.json({ ok: true });
});

app.delete('/api/friends/:id', requireAuth, (req, res) => {
  const targetId = Number(req.params.id);
  db.prepare('DELETE FROM friendships WHERE ((requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))').run(req.session.userId, targetId, targetId, req.session.userId);
  res.json({ ok: true });
});

app.post('/api/blocks/:id', requireAuth, (req, res) => {
  const targetId = Number(req.params.id);
  if (!userById.get(targetId) || targetId === req.session.userId) return fail(res, 400, 'Choose a valid user.');
  db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id) VALUES (?, ?)').run(req.session.userId, targetId);
  db.prepare('DELETE FROM friendships WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)').run(req.session.userId, targetId, targetId, req.session.userId);
  res.json({ ok: true });
});

app.get('/api/communities', requireAuth, (req, res) => {
  const communities = db.prepare('SELECT c.*, m.role FROM communities c JOIN memberships m ON m.community_id = c.id WHERE m.user_id = ? ORDER BY c.name COLLATE NOCASE').all(req.session.userId);
  res.json({ communities });
});

app.post('/api/communities', requireAuth, (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!validText(name, 40)) return fail(res, 400, 'Community names must be 1–40 characters.');
  const invite = crypto.randomBytes(5).toString('hex');
  db.exec('BEGIN');
  let id;
  try {
    const result = db.prepare('INSERT INTO communities (name, invite_code, owner_id) VALUES (?, ?, ?)').run(name, invite, req.session.userId);
    id = Number(result.lastInsertRowid);
    db.prepare("INSERT INTO memberships (community_id, user_id, role) VALUES (?, ?, 'owner')").run(id, req.session.userId);
    db.prepare("INSERT INTO channels (community_id, name, type, description) VALUES (?, 'general', 'text', 'For everyday conversation.')").run(id);
    db.prepare("INSERT INTO channels (community_id, name, type, description) VALUES (?, 'Lounge', 'voice', 'Drop in and say hello.')").run(id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  res.status(201).json({ community: db.prepare('SELECT * FROM communities WHERE id = ?').get(id) });
});

app.post('/api/communities/join', requireAuth, (req, res) => {
  const code = typeof req.body?.inviteCode === 'string' ? req.body.inviteCode.trim() : '';
  const community = db.prepare('SELECT * FROM communities WHERE invite_code = ?').get(code);
  if (!community) return fail(res, 404, 'That invitation code is not valid.');
  db.prepare("INSERT OR IGNORE INTO memberships (community_id, user_id) VALUES (?, ?)").run(community.id, req.session.userId);
  res.json({ community });
});

app.post('/api/communities/:id/leave', requireAuth, (req, res) => {
  const membership = db.prepare('SELECT role FROM memberships WHERE community_id = ? AND user_id = ?').get(Number(req.params.id), req.session.userId);
  if (!membership) return fail(res, 404, 'You are not a member of this community.');
  if (membership.role === 'owner') return fail(res, 400, 'Transfer ownership before leaving this community.');
  db.prepare('DELETE FROM memberships WHERE community_id = ? AND user_id = ?').run(Number(req.params.id), req.session.userId);
  res.json({ ok: true });
});

app.patch('/api/communities/:id', requireAuth, (req, res) => {
  const communityId = Number(req.params.id);
  const membership = db.prepare('SELECT role FROM memberships WHERE community_id = ? AND user_id = ?').get(communityId, req.session.userId);
  if (!membership || membership.role !== 'owner') return fail(res, 403, 'Only the community owner can change its details.');
  const { name, icon } = req.body || {};
  if (name !== undefined && (typeof name !== 'string' || !validText(name.trim(), 40))) return fail(res, 400, 'Community names must be 1–40 characters.');
  if (icon !== undefined && (typeof icon !== 'string' || icon.length > 350000 || !/^data:image\/(png|jpeg|gif|webp);base64,/.test(icon))) return fail(res, 400, 'Choose a valid image under 256 KB.');
  db.prepare('UPDATE communities SET name = COALESCE(?, name), icon = COALESCE(?, icon) WHERE id = ?').run(name?.trim() || null, icon || null, communityId);
  res.json({ community: db.prepare('SELECT * FROM communities WHERE id = ?').get(communityId) });
});

app.get('/api/communities/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!isMember(id, req.session.userId)) return fail(res, 403, 'Join this community to view it.');
  const community = db.prepare('SELECT * FROM communities WHERE id = ?').get(id);
  const channels = db.prepare('SELECT * FROM channels WHERE community_id = ? ORDER BY id').all(id).filter((channel) => canAccessChannel(channel, req.session.userId));
  const members = db.prepare("SELECT u.id, u.username, u.avatar, u.status, u.status_message, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.community_id = ? ORDER BY CASE u.status WHEN 'online' THEN 0 WHEN 'away' THEN 1 ELSE 2 END, u.username COLLATE NOCASE").all(id).map((u) => ({ ...cleanUser(u), role: u.role }));
  res.json({ community, channels, members });
});

app.post('/api/communities/:id/channels', requireAuth, (req, res) => {
  const communityId = Number(req.params.id);
  const membership = db.prepare('SELECT role FROM memberships WHERE community_id = ? AND user_id = ?').get(communityId, req.session.userId);
  if (!membership || !['owner', 'admin'].includes(membership.role)) return fail(res, 403, 'Only community managers can add channels.');
  const { name, type, description = '', readRole = 'member', writeRole = 'member' } = req.body || {};
  const roleRank = { member: 0, admin: 1, owner: 2 };
  if (!validText(name, 40) || !['text', 'voice'].includes(type) || typeof description !== 'string' || description.length > 160 || !['member', 'admin', 'owner'].includes(readRole) || !['member', 'admin', 'owner'].includes(writeRole) || roleRank[writeRole] < roleRank[readRole]) return fail(res, 400, 'Enter a channel name and valid permissions; write access cannot be narrower than read access.');
  const result = db.prepare('INSERT INTO channels (community_id, name, type, description, read_role, write_role) VALUES (?, ?, ?, ?, ?, ?)').run(communityId, name.trim().replace(/\s+/g, '-').toLowerCase(), type, description, readRole, writeRole);
  res.status(201).json({ channel: db.prepare('SELECT * FROM channels WHERE id = ?').get(Number(result.lastInsertRowid)) });
});

app.patch('/api/channels/:id/permissions', requireAuth, (req, res) => {
  const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(Number(req.params.id));
  if (!channel) return fail(res, 404, 'Channel not found.');
  const actor = db.prepare('SELECT role FROM memberships WHERE community_id = ? AND user_id = ?').get(channel.community_id, req.session.userId);
  if (!actor || !['owner', 'admin'].includes(actor.role)) return fail(res, 403, 'Only community managers can change channel permissions.');
  const { readRole, writeRole } = req.body || {};
  const roleRank = { member: 0, admin: 1, owner: 2 };
  if (!['member', 'admin', 'owner'].includes(readRole) || !['member', 'admin', 'owner'].includes(writeRole) || roleRank[writeRole] < roleRank[readRole]) return fail(res, 400, 'Choose valid read and write roles; write access cannot be narrower than read access.');
  db.prepare('UPDATE channels SET read_role = ?, write_role = ? WHERE id = ?').run(readRole, writeRole, channel.id);
  refreshChannelSubscriptions(channel.community_id);
  res.json({ channel: db.prepare('SELECT * FROM channels WHERE id = ?').get(channel.id) });
});

app.patch('/api/communities/:id/members/:userId', requireAuth, (req, res) => {
  const communityId = Number(req.params.id);
  const targetId = Number(req.params.userId);
  const actor = db.prepare('SELECT role FROM memberships WHERE community_id = ? AND user_id = ?').get(communityId, req.session.userId);
  const target = db.prepare('SELECT role FROM memberships WHERE community_id = ? AND user_id = ?').get(communityId, targetId);
  if (!actor || actor.role !== 'owner' || !target || target.role === 'owner' || !['admin', 'member'].includes(req.body?.role)) return fail(res, 403, 'Only the owner can change a member role.');
  db.prepare('UPDATE memberships SET role = ? WHERE community_id = ? AND user_id = ?').run(req.body.role, communityId, targetId);
  refreshChannelSubscriptions(communityId);
  res.json({ ok: true });
});

app.delete('/api/communities/:id/members/:userId', requireAuth, (req, res) => {
  const communityId = Number(req.params.id);
  const targetId = Number(req.params.userId);
  const actor = db.prepare('SELECT role FROM memberships WHERE community_id = ? AND user_id = ?').get(communityId, req.session.userId);
  const target = db.prepare('SELECT role FROM memberships WHERE community_id = ? AND user_id = ?').get(communityId, targetId);
  if (!actor || !['owner', 'admin'].includes(actor.role) || !target || target.role === 'owner' || (target.role === 'admin' && actor.role !== 'owner')) return fail(res, 403, 'You cannot remove this member.');
  db.prepare('DELETE FROM memberships WHERE community_id = ? AND user_id = ?').run(communityId, targetId);
  refreshChannelSubscriptions(communityId);
  res.json({ ok: true });
});

app.get('/api/messages', requireAuth, (req, res) => {
  const userId = req.session.userId;
  let rows;
  if (req.query.channelId) {
    const channelId = Number(req.query.channelId);
    const channel = db.prepare("SELECT * FROM channels WHERE id = ? AND type = 'text'").get(channelId);
    if (!channel || !canAccessChannel(channel, userId, 'read_role')) return fail(res, 403, 'You cannot read this channel.');
    rows = db.prepare('SELECT m.*, u.username, u.avatar, u.status, u.status_message FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.channel_id = ? ORDER BY m.id DESC LIMIT 100').all(channelId).reverse();
  } else if (req.query.userId) {
    const targetId = Number(req.query.userId);
    if (!userById.get(targetId) || targetId === userId || !isFriend(userId, targetId)) return fail(res, 403, 'You can message friends only.');
    const key = roomForDm(userId, targetId);
    rows = db.prepare('SELECT m.*, u.username, u.avatar, u.status, u.status_message FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.thread_key = ? ORDER BY m.id DESC LIMIT 100').all(key).reverse();
  } else return fail(res, 400, 'Choose a channel or friend conversation.');
  res.json({ messages: rows.map(messageRow) });
});

app.post('/api/messages', requireAuth, (req, res) => {
  const { channelId, userId: targetId, content, image } = req.body || {};
  if (content !== undefined && typeof content !== 'string') return fail(res, 400, 'Message text must be plain text.');
  if ((!validText(content || '', 1800) && !image) || (image && (typeof image !== 'string' || image.length > 1400000 || !/^data:image\/(png|jpeg|gif|webp);base64,/.test(image)))) return fail(res, 400, 'Write a message or attach an image under 1 MB.');
  let threadKey = null;
  let channel = null;
  if (channelId) {
    channel = db.prepare("SELECT * FROM channels WHERE id = ? AND type = 'text'").get(Number(channelId));
    if (!channel || !canAccessChannel(channel, req.session.userId, 'write_role')) return fail(res, 403, 'You cannot send messages in this channel.');
  } else if (targetId) {
    if (!userById.get(Number(targetId)) || !isFriend(req.session.userId, Number(targetId))) return fail(res, 403, 'You can message friends only.');
    if (db.prepare('SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)').get(req.session.userId, targetId, targetId, req.session.userId)) return fail(res, 403, 'This conversation is unavailable.');
    threadKey = roomForDm(req.session.userId, targetId);
  } else return fail(res, 400, 'Choose a channel or friend conversation.');
  const result = db.prepare('INSERT INTO messages (channel_id, thread_key, sender_id, content, image) VALUES (?, ?, ?, ?, ?)')
    .run(channel?.id || null, threadKey, req.session.userId, (content || '').trim(), image || null);
  const row = db.prepare('SELECT m.*, u.username, u.avatar, u.status, u.status_message FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?').get(Number(result.lastInsertRowid));
  const payload = messageRow(row);
  if (channel) io.to(`channel:${channel.id}`).emit('message', { channelId: channel.id, message: payload });
  else io.to(threadKey).emit('message', { threadKey, message: payload });
  res.status(201).json({ message: payload });
});

app.delete('/api/messages/:id', requireAuth, (req, res) => {
  const message = db.prepare('SELECT * FROM messages WHERE id = ? AND sender_id = ?').get(Number(req.params.id), req.session.userId);
  if (!message) return fail(res, 404, 'Message not found or not yours to delete.');
  db.prepare('DELETE FROM messages WHERE id = ?').run(message.id);
  const room = message.channel_id ? `channel:${message.channel_id}` : message.thread_key;
  io.to(room).emit('message-deleted', { id: message.id });
  res.json({ ok: true });
});

app.get('/api/conversations', requireAuth, (req, res) => {
  const id = req.session.userId;
  const rows = db.prepare("SELECT DISTINCT thread_key FROM messages WHERE thread_key LIKE 'dm:%' AND (sender_id = ? OR thread_key LIKE ?)").all(id, `%:${id}`);
  const friendIds = db.prepare("SELECT CASE WHEN requester_id = ? THEN addressee_id ELSE requester_id END AS id FROM friendships WHERE status = 'accepted' AND (requester_id = ? OR addressee_id = ?)").all(id, id, id).map((r) => r.id);
  const ids = [...new Set([...friendIds, ...rows.map((r) => r.thread_key.split(':').map(Number).find((n) => n !== id))])].filter((n) => n && n !== id);
  const users = ids.map((friendId) => cleanUser(userById.get(friendId))).filter(Boolean);
  res.json({ conversations: users });
});

app.get('/api/communities/:id/invite', requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!isMember(id, req.session.userId)) return fail(res, 403, 'Join this community first.');
  res.json({ inviteCode: db.prepare('SELECT invite_code FROM communities WHERE id = ?').get(id).invite_code });
});

io.on('connection', (socket) => {
  const userId = socket.request.session.userId;
  if (!userId || !userById.get(userId)) return socket.disconnect(true);
  db.prepare("UPDATE users SET status = CASE WHEN invisible = 1 THEN 'offline' WHEN status = 'offline' THEN 'online' ELSE status END WHERE id = ?").run(userId);
  io.emit('presence', cleanUser(userById.get(userId)));
  const channelIds = db.prepare("SELECT c.* FROM channels c JOIN memberships m ON m.community_id = c.community_id WHERE m.user_id = ? AND c.type = 'text'").all(userId);
  for (const channel of channelIds) if (canAccessChannel(channel, userId, 'read_role')) socket.join(`channel:${channel.id}`);
  socket.on('join-channel', (channelId) => {
    const channel = db.prepare("SELECT * FROM channels WHERE id = ? AND type = 'text'").get(Number(channelId));
    if (channel && canAccessChannel(channel, userId, 'read_role')) socket.join(`channel:${Number(channelId)}`);
  });
  socket.on('join-dm', (targetId) => {
    if (Number.isInteger(Number(targetId)) && isFriend(userId, Number(targetId))) socket.join(roomForDm(userId, Number(targetId)));
  });
  socket.on('typing', ({ channelId, userId: targetId } = {}) => {
    const channel = channelId && db.prepare("SELECT * FROM channels WHERE id = ? AND type = 'text'").get(Number(channelId));
    if (channel && canAccessChannel(channel, userId, 'write_role')) socket.to(`channel:${Number(channelId)}`).emit('typing', { channelId: Number(channelId), user: cleanUser(userById.get(userId)) });
    else if (targetId && isFriend(userId, Number(targetId))) socket.to(roomForDm(userId, Number(targetId))).emit('typing', { threadKey: roomForDm(userId, Number(targetId)), user: cleanUser(userById.get(userId)) });
  });
  socket.on('voice-join', ({ channelId } = {}) => {
    const channel = db.prepare("SELECT * FROM channels WHERE id = ? AND type = 'voice'").get(Number(channelId));
    if (!channel || !canAccessChannel(channel, userId, 'write_role')) return;
    for (const room of socket.rooms) if (room.startsWith('voice:')) socket.leave(room);
    socket.join(`voice:${channelId}`);
    socket.to(`voice:${channelId}`).emit('voice-peer', { userId, socketId: socket.id });
    socket.emit('voice-peers', [...(io.sockets.adapter.rooms.get(`voice:${channelId}`) || [])].filter((id) => id !== socket.id).map((id) => {
      const peer = io.sockets.sockets.get(id);
      const peerId = peer?.request.session.userId;
      return { socketId: id, user: cleanUser(userById.get(peerId)) };
    }).filter((peer) => peer.user));
  });
  socket.on('voice-leave', () => {
    for (const room of socket.rooms) {
      if (room.startsWith('voice:')) {
        socket.to(room).emit('voice-peer-left', { socketId: socket.id, userId });
        socket.leave(room);
      }
    }
  });
  socket.on('voice-signal', ({ to, signal, channelId } = {}) => {
    if (typeof to === 'string' && socket.rooms.has(`voice:${Number(channelId)}`) && io.sockets.sockets.get(to)?.rooms.has(`voice:${Number(channelId)}`)) {
      io.to(to).emit('voice-signal', { from: socket.id, signal, userId });
    }
  });
  socket.on('disconnecting', () => {
    for (const room of socket.rooms) if (room.startsWith('voice:')) socket.to(room).emit('voice-peer-left', { socketId: socket.id, userId });
  });
  socket.on('disconnect', () => {
    const stillOnline = [...io.sockets.sockets.values()].some((client) => client.request.session.userId === userId);
    if (!stillOnline) {
      db.prepare("UPDATE users SET status = 'offline' WHERE id = ?").run(userId);
      io.emit('presence', cleanUser(userById.get(userId)));
    }
  });
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const port = Number(process.env.PORT) || 3000;
server.listen(port, () => console.log(`NexTalk listening on http://localhost:${port}`));
