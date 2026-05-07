const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 5000;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'RetroGramAdmin';

const MAX_MESSAGES = 100;
const MAX_MSG_LENGTH = 500;
const RATE_COUNT = 5;
const RATE_WINDOW = 3000;
const PREMIUM_PRICE = 100;

const users = {};
const onlineUsers = {};
const privateMessages = {};
const rateLimitMap = {};
const dmTyping = {};
const giftCatalog = {}; // id -> {id, name, emoji, imageUrl, price, createdAt}
let giftCounter = 0;

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}
function hashPwd(pwd) {
  return crypto.createHash('sha256').update(String(pwd) + 'rg_salt_2024').digest('hex');
}
function checkRate(sid) {
  const now = Date.now();
  if (!rateLimitMap[sid] || now > rateLimitMap[sid].resetAt) {
    rateLimitMap[sid] = { count: 1, resetAt: now + RATE_WINDOW };
    return true;
  }
  if (rateLimitMap[sid].count >= RATE_COUNT) return false;
  rateLimitMap[sid].count++;
  return true;
}
function broadcastUsers() {
  const list = Object.entries(users).map(([u, d]) => ({
    username: u, badge: d.badge, links: d.links, premium: d.premium || false,
    online: Object.values(onlineUsers).includes(u), banned: d.banned,
  }));
  io.emit('allUsers', list);
}
function getDMKey(a, b) { return [a, b].sort().join(':'); }
function getFavKey(username) { return username + ':fav:' + username; }
function getAdminUserList() {
  return Object.entries(users).map(([u, d]) => ({
    username: u, badge: d.badge, links: d.links, premium: d.premium || false,
    banned: d.banned, banReason: d.banReason, registered: d.registered,
    online: Object.values(onlineUsers).includes(u),
  }));
}
function sendFavMessage(username, text, type = 'system') {
  const key = getFavKey(username);
  if (!privateMessages[key]) privateMessages[key] = [];
  privateMessages[key].push({
    id: crypto.randomUUID(), from: '__system__', to: username,
    text, timestamp: Date.now(), type,
  });
}
function getConversationPartners(username) {
  const partners = new Set();
  Object.keys(privateMessages).forEach(key => {
    if (!key.includes(username) || key.startsWith(username + ':fav:') || key.endsWith(':fav:' + username)) return;
    const parts = key.split(':');
    parts.forEach(u => { if (u !== username) partners.add(u); });
  });
  return [...partners].filter(u => users[u]);
}

function loginUser(socket, username) {
  if (users[username]?.banned) {
    return socket.emit('authError', { message: `Вы заблокированы: ${users[username].banReason || 'без причины'}` });
  }
  const existing = [...io.sockets.sockets.values()].find(s => s.id !== socket.id && onlineUsers[s.id] === username);
  if (existing) { existing.emit('kicked', {}); delete onlineUsers[existing.id]; }
  onlineUsers[socket.id] = username;
  socket.emit('authSuccess', {
    username, badge: users[username]?.badge || null,
    links: users[username]?.links || 0, isAdmin: username === ADMIN_USERNAME,
    premium: users[username]?.premium || false,
  });
  broadcastUsers();
}

io.on('connection', socket => {

  socket.on('register', ({ username, password }) => {
    const u = escapeHtml(String(username || '').trim()).slice(0, 32);
    if (u.length < 3) return socket.emit('authError', { message: 'Имя: минимум 3 символа' });
    if (!/^[a-zA-Z0-9_а-яёА-ЯЁ]+$/u.test(u)) return socket.emit('authError', { message: 'Допустимо: буквы, цифры, _' });
    if (users[u]) return socket.emit('authError', { message: 'Имя уже занято' });
    const p = String(password || '');
    if (p.length < 4) return socket.emit('authError', { message: 'Пароль: минимум 4 символа' });
    users[u] = { password: hashPwd(p), badge: null, links: 0, banned: false, banReason: '', registered: Date.now(), premium: false, premiumSince: null, giftsReceived: [] };
    sendFavMessage(u, '👋 Добро пожаловать в RetroGram! Это ваш личный чат «Избранное» — сохраняйте заметки и получайте уведомления здесь.');
    sendFavMessage(u, `💎 Премиум-подписка доступна за ${PREMIUM_PRICE} Links. Откройте Настройки → Премиум для активации.`);
    loginUser(socket, u);
  });

  socket.on('login', ({ username, password }) => {
    const u = escapeHtml(String(username || '').trim()).slice(0, 32);
    if (!users[u]) return socket.emit('authError', { message: 'Пользователь не найден', code: 'NOT_FOUND' });
    if (users[u].banned) return socket.emit('authError', { message: `Вы заблокированы: ${users[u].banReason || 'без причины'}`, code: 'BANNED' });
    if (users[u].password !== hashPwd(String(password || ''))) return socket.emit('authError', { message: 'Неверный пароль', code: 'WRONG_PASSWORD' });
    loginUser(socket, u);
  });

  socket.on('resetAccount', ({ username }) => {
    const u = escapeHtml(String(username || '').trim()).slice(0, 32);
    if (!users[u]) return socket.emit('authError', { message: 'Пользователь не найден', code: 'NOT_FOUND' });
    delete users[u];
    const favKey = getFavKey(u);
    delete privateMessages[favKey];
    Object.keys(privateMessages).forEach(k => {
      if (k.includes(u)) delete privateMessages[k];
    });
    if (onlineUsers[socket.id] === u) delete onlineUsers[socket.id];
    broadcastUsers();
    socket.emit('accountReset');
  });

  socket.on('getAllUsers', () => {
    const username = onlineUsers[socket.id];
    if (!username) return;
    socket.emit('allUsers', Object.entries(users).map(([u, d]) => ({
      username: u, badge: d.badge, links: d.links, premium: d.premium || false,
      online: Object.values(onlineUsers).includes(u), banned: d.banned,
    })));
  });

  socket.on('openDM', ({ username: target }) => {
    const username = onlineUsers[socket.id];
    if (!username) return;
    if (target === '__fav__') {
      const key = getFavKey(username);
      socket.emit('dmHistory', { with: '__fav__', messages: privateMessages[key] || [] });
    } else {
      if (!users[target]) return;
      const key = getDMKey(username, target);
      socket.emit('dmHistory', { with: target, messages: privateMessages[key] || [] });
    }
  });

  socket.on('sendDM', ({ to, text }) => {
    const username = onlineUsers[socket.id];
    if (!username) return;
    if (users[username]?.banned) return socket.emit('banned', { reason: users[username].banReason });
    if (!checkRate(socket.id)) return socket.emit('rateLimit', {});
    const safe = escapeHtml(String(text || '').trim()).slice(0, MAX_MSG_LENGTH);
    if (!safe) return;
    if (to === '__fav__') {
      const key = getFavKey(username);
      if (!privateMessages[key]) privateMessages[key] = [];
      const msg = { id: crypto.randomUUID(), from: username, to: '__fav__', text: safe, timestamp: Date.now(), type: 'msg', badge: users[username]?.badge || null };
      privateMessages[key].push(msg);
      if (privateMessages[key].length > MAX_MESSAGES) privateMessages[key].shift();
      socket.emit('dmMessage', msg);
      return;
    }
    if (!users[to]) return;
    const key = getDMKey(username, to);
    if (!privateMessages[key]) privateMessages[key] = [];
    const msg = { id: crypto.randomUUID(), from: username, to, text: safe, timestamp: Date.now(), type: 'msg', badge: users[username]?.badge || null };
    privateMessages[key].push(msg);
    if (privateMessages[key].length > MAX_MESSAGES) privateMessages[key].shift();
    const recipientSocket = [...io.sockets.sockets.values()].find(s => onlineUsers[s.id] === to);
    if (recipientSocket) recipientSocket.emit('dmMessage', msg);
    socket.emit('dmMessage', msg);
  });

  socket.on('dmTyping', ({ to, isTyping }) => {
    const username = onlineUsers[socket.id];
    if (!username || to === '__fav__') return;
    const recipientSocket = [...io.sockets.sockets.values()].find(s => onlineUsers[s.id] === to);
    if (recipientSocket) recipientSocket.emit('dmTypingUpdate', { from: username, isTyping });
  });

  socket.on('getProfile', ({ username }) => {
    if (username === '__fav__') return;
    if (!users[username]) return socket.emit('profileData', null);
    socket.emit('profileData', {
      username, badge: users[username].badge, links: users[username].links,
      registered: users[username].registered, online: Object.values(onlineUsers).includes(username),
      banned: users[username].banned, premium: users[username].premium || false,
      premiumSince: users[username].premiumSince || null,
      giftsReceived: users[username].giftsReceived || [],
    });
  });

  socket.on('getGiftCatalog', () => {
    socket.emit('giftCatalog', Object.values(giftCatalog));
  });

  socket.on('buyPremium', () => {
    const username = onlineUsers[socket.id];
    if (!username || !users[username]) return;
    if (users[username].premium) return socket.emit('premiumResult', { ok: false, text: 'У вас уже есть Премиум!' });
    if (users[username].links < PREMIUM_PRICE) return socket.emit('premiumResult', { ok: false, text: `Недостаточно Links. Нужно ${PREMIUM_PRICE}, у вас ${users[username].links}.` });
    users[username].links -= PREMIUM_PRICE;
    users[username].premium = true;
    users[username].premiumSince = Date.now();
    sendFavMessage(username, `✅ Премиум-подписка активирована! Потрачено ${PREMIUM_PRICE} Links. Наслаждайтесь привилегиями!`);
    socket.emit('premiumResult', { ok: true, text: 'Премиум активирован!', links: users[username].links });
    broadcastUsers();
    const favKey = getFavKey(username);
    socket.emit('favNewMessage', privateMessages[favKey][privateMessages[favKey].length - 1]);
  });

  socket.on('sendGift', ({ to, giftId }) => {
    const username = onlineUsers[socket.id];
    if (!username || !users[username] || !users[to] || !giftCatalog[giftId]) return;
    if (to === username) return socket.emit('giftResult', { ok: false, text: 'Нельзя отправить подарок себе' });
    const gift = giftCatalog[giftId];
    if (users[username].links < gift.price) return socket.emit('giftResult', { ok: false, text: `Недостаточно Links. Нужно ${gift.price}.` });
    users[username].links -= gift.price;
    if (!users[to].giftsReceived) users[to].giftsReceived = [];
    users[to].giftsReceived.push({ giftId, fromUsername: username, timestamp: Date.now(), giftName: gift.name, giftEmoji: gift.emoji, giftImageUrl: gift.imageUrl });
    const giftMsg = {
      id: crypto.randomUUID(), from: username, to,
      text: `🎁 ${username} отправил подарок: ${gift.emoji} ${gift.name}`,
      timestamp: Date.now(), type: 'gift',
      giftId, giftName: gift.name, giftEmoji: gift.emoji, giftImageUrl: gift.imageUrl,
    };
    const key = getDMKey(username, to);
    if (!privateMessages[key]) privateMessages[key] = [];
    privateMessages[key].push(giftMsg);
    const recipientSocket = [...io.sockets.sockets.values()].find(s => onlineUsers[s.id] === to);
    if (recipientSocket) recipientSocket.emit('dmMessage', giftMsg);
    socket.emit('dmMessage', giftMsg);
    sendFavMessage(to, `🎁 Вы получили подарок от ${username}: ${gift.emoji} ${gift.name}!`);
    if (recipientSocket) {
      const favKey = getFavKey(to);
      recipientSocket.emit('favNewMessage', privateMessages[favKey][privateMessages[favKey].length - 1]);
    }
    socket.emit('giftResult', { ok: true, text: `Подарок «${gift.name}» отправлен!`, links: users[username].links });
    broadcastUsers();
  });

  // ── ADMIN ──
  socket.on('admin_getUsers', () => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    socket.emit('adminUserList', getAdminUserList());
  });
  socket.on('admin_ban', ({ username, reason }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    if (!users[username]) return socket.emit('adminMsg', { ok: false, text: 'Пользователь не найден' });
    if (username === ADMIN_USERNAME) return socket.emit('adminMsg', { ok: false, text: 'Нельзя забанить администратора' });
    users[username].banned = true;
    users[username].banReason = escapeHtml(String(reason || 'нарушение правил'));
    const s = [...io.sockets.sockets.values()].find(s => onlineUsers[s.id] === username);
    if (s) { s.emit('banned', { reason: users[username].banReason }); delete onlineUsers[s.id]; }
    broadcastUsers();
    socket.emit('adminMsg', { ok: true, text: `${username} заблокирован` });
    socket.emit('adminUserList', getAdminUserList());
  });
  socket.on('admin_unban', ({ username }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    if (!users[username]) return socket.emit('adminMsg', { ok: false, text: 'Пользователь не найден' });
    users[username].banned = false; users[username].banReason = '';
    broadcastUsers();
    socket.emit('adminMsg', { ok: true, text: `${username} разблокирован` });
    socket.emit('adminUserList', getAdminUserList());
  });
  socket.on('admin_setBadge', ({ username, badge }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    if (!users[username]) return socket.emit('adminMsg', { ok: false, text: 'Пользователь не найден' });
    users[username].badge = badge || null;
    broadcastUsers();
    socket.emit('adminMsg', { ok: true, text: badge ? `Значок "${badge}" выдан ${username}` : `Значок убран у ${username}` });
    socket.emit('adminUserList', getAdminUserList());
  });
  socket.on('admin_setLinks', ({ username, amount }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    if (!users[username]) return socket.emit('adminMsg', { ok: false, text: 'Пользователь не найден' });
    users[username].links = Math.max(0, parseInt(amount) || 0);
    broadcastUsers();
    socket.emit('adminMsg', { ok: true, text: `Links ${username}: ${users[username].links}` });
    socket.emit('adminUserList', getAdminUserList());
  });
  socket.on('admin_clearDMs', ({ username }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    const keys = Object.keys(privateMessages).filter(k => k.includes(username));
    keys.forEach(k => delete privateMessages[k]);
    socket.emit('adminMsg', { ok: true, text: `Переписка ${username} очищена` });
  });
  socket.on('admin_addGift', ({ name, emoji, imageUrl, price }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    const n = escapeHtml(String(name || '').trim()).slice(0, 40);
    const e = escapeHtml(String(emoji || '🎁').trim()).slice(0, 10);
    const img = escapeHtml(String(imageUrl || '').trim()).slice(0, 300);
    const p = Math.max(1, parseInt(price) || 10);
    if (!n) return socket.emit('adminMsg', { ok: false, text: 'Название подарка обязательно' });
    const id = 'gift_' + (++giftCounter) + '_' + Date.now();
    giftCatalog[id] = { id, name: n, emoji: e, imageUrl: img, price: p, createdAt: Date.now() };
    socket.emit('adminMsg', { ok: true, text: `Подарок «${n}» добавлен` });
    socket.emit('adminGiftList', Object.values(giftCatalog));
  });
  socket.on('admin_removeGift', ({ id }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    if (!giftCatalog[id]) return socket.emit('adminMsg', { ok: false, text: 'Подарок не найден' });
    const name = giftCatalog[id].name;
    delete giftCatalog[id];
    socket.emit('adminMsg', { ok: true, text: `Подарок «${name}» удалён` });
    socket.emit('adminGiftList', Object.values(giftCatalog));
  });
  socket.on('admin_getGifts', () => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    socket.emit('adminGiftList', Object.values(giftCatalog));
  });

  socket.on('disconnect', () => {
    const u = onlineUsers[socket.id];
    if (u) {
      delete onlineUsers[socket.id];
      delete rateLimitMap[socket.id];
      broadcastUsers();
    }
  });
});

// ─────────────────────────────────────────────────────────────
// EMBEDDED FRONTEND
// ─────────────────────────────────────────────────────────────
const HTML = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1.0,maximum-scale=1.0,user-scalable=no"/>
<title>RetroGram</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
:root{
  --bg:#0a0a0f;
  --glass:rgba(255,255,255,0.04);
  --glass2:rgba(255,255,255,0.08);
  --glass3:rgba(255,255,255,0.13);
  --border:rgba(255,255,255,0.08);
  --border2:rgba(255,255,255,0.15);
  --accent:#2AABEE;
  --accent2:#1a8fd1;
  --accent3:rgba(42,171,238,0.15);
  --text:#e8eaed;
  --text2:#8b949e;
  --text3:#6e7681;
  --red:#ff4757;
  --green:#2ed573;
  --gold:#ffd700;
  --purple:#a855f7;
  --orange:#f97316;
  --shadow:0 8px 32px rgba(0,0,0,0.5);
  --shadow2:0 4px 16px rgba(0,0,0,0.3);
  --nav-h:60px;
  --top-h:56px;
  --premium:#f59e0b;
}
html,body{height:100%;width:100%;overflow:hidden;
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;
  background:var(--bg);color:var(--text)}
::-webkit-scrollbar{width:4px}
::-webkit-scrollbar-thumb{background:var(--glass3);border-radius:4px}

/* ── PAGE SWITCHING ── */
.page{display:none;width:100%;height:100%;flex-direction:column}
.page.active{display:flex}

/* ── AUTH ── */
#authPage{
  align-items:center;justify-content:center;
  background:
    radial-gradient(ellipse at 20% 50%,rgba(42,171,238,0.09) 0%,transparent 55%),
    radial-gradient(ellipse at 80% 20%,rgba(168,85,247,0.07) 0%,transparent 50%),
    var(--bg);
  padding:20px;
}
.auth-card{
  width:100%;max-width:400px;
  background:rgba(255,255,255,0.045);
  border:1px solid var(--border2);
  border-radius:24px;padding:40px 32px;
  backdrop-filter:blur(40px);
  box-shadow:var(--shadow),inset 0 1px 0 rgba(255,255,255,0.08);
  animation:fadeUp .4s ease;
}
@keyframes fadeUp{from{opacity:0;transform:translateY(20px)}to{opacity:1;transform:translateY(0)}}
.auth-logo{text-align:center;margin-bottom:28px}
.auth-logo-icon{
  width:80px;height:80px;border-radius:50%;
  display:flex;align-items:center;justify-content:center;
  font-size:38px;margin:0 auto 14px;
  background:linear-gradient(135deg,var(--accent),var(--purple));
  box-shadow:0 0 40px rgba(42,171,238,0.45),0 0 0 0 rgba(42,171,238,0.3);
  animation:logoPulse 2.6s ease-in-out infinite;
}
@keyframes logoPulse{
  0%,100%{box-shadow:0 0 40px rgba(42,171,238,0.45),0 0 0 0 rgba(42,171,238,0.3)}
  50%{box-shadow:0 0 55px rgba(168,85,247,0.6),0 0 0 14px rgba(42,171,238,0)}
}
.auth-logo h1{font-size:26px;font-weight:700;letter-spacing:-.5px}
.auth-logo p{font-size:13px;color:var(--text2);margin-top:5px}
.auth-tabs{display:flex;background:rgba(0,0,0,0.35);border-radius:12px;padding:4px;margin-bottom:24px}
.auth-tab{
  flex:1;padding:10px;text-align:center;border-radius:10px;cursor:pointer;
  font-size:14px;font-weight:500;color:var(--text2);transition:.2s;border:none;background:none;
}
.auth-tab.active{background:var(--glass2);color:var(--text);box-shadow:var(--shadow2)}
.auth-field{margin-bottom:16px}
.auth-field label{display:block;font-size:13px;font-weight:500;color:var(--text2);margin-bottom:8px}
.auth-field input{
  width:100%;padding:13px 16px;
  background:rgba(0,0,0,0.3);border:1px solid var(--border2);
  border-radius:12px;color:var(--text);font-size:15px;outline:none;transition:.2s;
}
.auth-field input:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent3)}
.auth-field input::placeholder{color:var(--text3)}
.auth-btn{
  width:100%;padding:14px;margin-top:4px;
  background:linear-gradient(135deg,var(--accent),var(--accent2));
  border:none;border-radius:12px;
  color:#fff;font-size:15px;font-weight:600;cursor:pointer;transition:.2s;
  box-shadow:0 4px 20px rgba(42,171,238,0.3);
}
.auth-btn:hover{transform:translateY(-1px);box-shadow:0 6px 24px rgba(42,171,238,0.4)}
.auth-btn:active{transform:translateY(0)}
.auth-btn:disabled{opacity:.6;cursor:not-allowed;transform:none}
.auth-error{
  background:rgba(255,71,87,0.1);border:1px solid rgba(255,71,87,0.3);
  border-radius:10px;padding:10px 14px;
  font-size:13px;color:var(--red);margin-top:12px;display:none;
}
.reset-dialog{
  display:none;margin-top:14px;
  background:rgba(255,165,0,0.08);border:1px solid rgba(255,165,0,0.35);
  border-radius:12px;padding:14px 16px;
}
.reset-dialog.show{display:block}
.reset-dialog p{font-size:14px;color:#ffb347;margin-bottom:12px;font-weight:500}
.reset-dialog-btns{display:flex;gap:10px}
.reset-yes{flex:1;padding:9px;border:none;border-radius:9px;font-size:13px;font-weight:600;cursor:pointer;background:rgba(255,71,87,0.85);color:#fff;transition:opacity .2s}
.reset-yes:hover{opacity:.85}
.reset-no{flex:1;padding:9px;border:1px solid rgba(255,255,255,0.15);border-radius:9px;font-size:13px;font-weight:500;cursor:pointer;background:rgba(255,255,255,0.05);color:var(--text2);transition:opacity .2s}
.reset-no:hover{opacity:.75}

/* ── APP PAGE ── */
#appPage{position:relative}

/* ── TOPBAR ── */
.topbar{
  display:flex;align-items:center;padding:0 12px;height:var(--top-h);
  background:rgba(10,10,20,0.9);border-bottom:1px solid var(--border);
  backdrop-filter:blur(20px);gap:10px;flex-shrink:0;z-index:10;
}
.topbar-logo{display:flex;align-items:center;gap:10px;flex:1;min-width:0;cursor:pointer}
.topbar-logo-icon{
  width:36px;height:36px;border-radius:50%;flex-shrink:0;
  background:linear-gradient(135deg,var(--accent),var(--purple));
  display:flex;align-items:center;justify-content:center;font-size:18px;
}
.topbar-name{font-weight:700;font-size:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:6px}
.topbar-sub{font-size:12px;color:var(--text2);white-space:nowrap}
.topbar-sub.on{color:var(--green)}
.back-btn{
  width:36px;height:36px;border-radius:50%;border:none;
  background:var(--glass);cursor:pointer;color:var(--text);
  display:flex;align-items:center;justify-content:center;font-size:20px;
  transition:.2s;flex-shrink:0;
}
.back-btn:hover{background:var(--glass2)}

/* ── CONTENT AREA ── */
.content-area{
  flex:1;overflow:hidden;position:relative;
  display:flex;flex-direction:column;
}

/* ── VIEWS ── */
.view{display:none;flex:1;flex-direction:column;overflow:hidden}
.view.active{display:flex}

/* ── CONTACTS VIEW ── */
.contacts-search-wrap{
  padding:12px 12px 8px;
  background:rgba(10,10,20,0.6);border-bottom:1px solid var(--border);
  flex-shrink:0;
}
.contacts-search{
  width:100%;padding:10px 14px;
  background:var(--glass2);border:1px solid var(--border2);
  border-radius:14px;color:var(--text);font-size:14px;outline:none;transition:.2s;
}
.contacts-search:focus{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent3)}
.contacts-search::placeholder{color:var(--text3)}
.contacts-list{flex:1;overflow-y:auto;padding:6px}
.contact-item{
  display:flex;align-items:center;gap:12px;padding:10px 12px;
  border-radius:14px;cursor:pointer;transition:.15s;margin-bottom:2px;
  border:1px solid transparent;
}
.contact-item:hover{background:var(--glass);border-color:var(--border)}
.contact-item:active{background:var(--glass2)}
.contact-item.fav-item{border-color:rgba(255,215,0,0.15)}
.ci-av{
  width:46px;height:46px;border-radius:50%;flex-shrink:0;
  display:flex;align-items:center;justify-content:center;
  font-size:18px;font-weight:700;color:#fff;position:relative;
}
.av-dot-sm{
  position:absolute;bottom:1px;right:1px;width:11px;height:11px;
  border-radius:50%;background:var(--green);border:2px solid var(--bg);
}
.ci-info{flex:1;min-width:0}
.ci-name{font-size:14px;font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:3px}
.ci-meta{font-size:12px;color:var(--text2);display:flex;align-items:center;gap:8px}
.ci-arrow{color:var(--text3);font-size:16px;flex-shrink:0}
.contacts-empty{text-align:center;padding:60px 20px;color:var(--text3)}
.contacts-empty .ei{font-size:48px;margin-bottom:12px}
.contacts-empty p{font-size:14px}
.contacts-count{font-size:12px;color:var(--text3);padding:6px 14px 2px;font-weight:500}
.contacts-section-label{font-size:11px;font-weight:600;color:var(--text3);text-transform:uppercase;letter-spacing:.6px;padding:8px 14px 4px}

/* ── CHAT VIEW ── */
.msgs-wrap{flex:1;overflow-y:auto;padding:10px 12px;scroll-behavior:smooth}
.msgs-inner{display:flex;flex-direction:column;gap:3px;min-height:100%;justify-content:flex-end}
.msg{display:flex;gap:8px;padding:2px 0;animation:msgIn .2s ease}
@keyframes msgIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
.msg-av{
  width:34px;height:34px;border-radius:50%;flex-shrink:0;
  display:flex;align-items:center;justify-content:center;
  font-size:13px;font-weight:700;color:#fff;align-self:flex-end;
}
.msg-body{max-width:75%}
.msg-head{display:flex;align-items:center;gap:5px;margin-bottom:3px;flex-wrap:wrap}
.msg-sender{font-size:12px;font-weight:600;color:var(--accent)}
.msg-time{font-size:11px;color:var(--text3)}
.bubble{
  background:var(--glass2);border:1px solid var(--border);
  border-radius:18px 18px 18px 4px;
  padding:9px 14px;font-size:14px;line-height:1.5;
  color:var(--text);word-break:break-word;
  backdrop-filter:blur(8px);
}
.msg.own{flex-direction:row-reverse}
.msg.own .msg-body{display:flex;flex-direction:column;align-items:flex-end}
.msg.own .msg-head{flex-direction:row-reverse}
.msg.own .bubble{
  background:linear-gradient(135deg,rgba(42,171,238,0.22),rgba(42,171,238,0.13));
  border-color:rgba(42,171,238,0.28);
  border-radius:18px 18px 4px 18px;
}
/* system message */
.msg-system{
  display:flex;justify-content:center;padding:4px 0;animation:msgIn .2s ease;
}
.msg-system-bubble{
  background:var(--glass);border:1px solid var(--border);
  border-radius:14px;padding:7px 14px;font-size:12px;color:var(--text2);
  text-align:center;max-width:85%;
}
/* gift message */
.bubble-gift{
  background:linear-gradient(135deg,rgba(255,215,0,0.1),rgba(249,115,22,0.08));
  border-color:rgba(255,215,0,0.25);
  display:flex;align-items:center;gap:10px;
}
.gift-img-sm{width:40px;height:40px;border-radius:10px;object-fit:cover;flex-shrink:0}
.gift-emoji-sm{font-size:32px;line-height:1;flex-shrink:0}
.gift-info-sm{flex:1;min-width:0}
.gift-name-sm{font-size:13px;font-weight:600;color:var(--gold)}
.gift-from-sm{font-size:11px;color:var(--text3);margin-top:2px}
.chat-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;flex:1;
  color:var(--text3);padding:40px 20px;text-align:center}
.chat-empty .ce-icon{font-size:52px;margin-bottom:14px}
.chat-empty h3{font-size:16px;color:var(--text2);font-weight:600;margin-bottom:6px}
.chat-empty p{font-size:13px}

/* ── TYPING ── */
.typing-bar{min-height:20px;padding:0 12px 4px;font-size:12px;color:var(--text3);display:flex;align-items:center;gap:6px}
.tdots{display:flex;gap:3px}
.tdots span{width:5px;height:5px;border-radius:50%;background:var(--text3);animation:td 1.2s infinite}
.tdots span:nth-child(2){animation-delay:.2s}
.tdots span:nth-child(3){animation-delay:.4s}
@keyframes td{0%,60%,100%{transform:translateY(0)}30%{transform:translateY(-5px)}}

/* ── INPUT BAR ── */
.input-bar{
  padding:8px 10px 10px;border-top:1px solid var(--border);
  background:rgba(10,10,20,0.8);backdrop-filter:blur(20px);
  display:flex;align-items:flex-end;gap:8px;flex-shrink:0;
}
.input-wrap{
  flex:1;background:var(--glass2);border:1px solid var(--border2);
  border-radius:22px;padding:9px 12px;
  display:flex;align-items:flex-end;gap:8px;transition:.2s;
}
.input-wrap:focus-within{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent3)}
#msgInput{
  flex:1;background:none;border:none;outline:none;
  color:var(--text);font-size:15px;resize:none;
  max-height:120px;line-height:1.4;font-family:inherit;
}
#msgInput::placeholder{color:var(--text3)}
.char-count{font-size:11px;color:var(--text3);white-space:nowrap;align-self:flex-end;padding-bottom:2px}
.char-count.warn{color:var(--red)}
.send-btn{
  width:42px;height:42px;border-radius:50%;border:none;flex-shrink:0;
  background:linear-gradient(135deg,var(--accent),var(--accent2));
  color:#fff;cursor:pointer;font-size:19px;
  display:flex;align-items:center;justify-content:center;
  transition:.2s;box-shadow:0 4px 14px rgba(42,171,238,0.3);
}
.send-btn:hover{transform:scale(1.06)}
.send-btn:active{transform:scale(.93)}
.gift-chat-btn{
  width:42px;height:42px;border-radius:50%;flex-shrink:0;
  background:rgba(255,215,0,0.08);border:1px solid rgba(255,215,0,0.2);
  color:var(--gold);cursor:pointer;font-size:20px;
  display:none;align-items:center;justify-content:center;
  transition:.2s;
}
.gift-chat-btn.show{display:flex}
.gift-chat-btn:hover{background:rgba(255,215,0,0.18);transform:scale(1.06)}
.gift-chat-btn:active{transform:scale(.93)}
.scroll-btn{
  position:absolute;bottom:130px;right:12px;
  width:36px;height:36px;border-radius:50%;
  background:var(--glass2);border:1px solid var(--border2);
  color:var(--text);cursor:pointer;font-size:17px;
  display:none;align-items:center;justify-content:center;
  box-shadow:var(--shadow2);backdrop-filter:blur(10px);z-index:5;transition:.2s;
}
.scroll-btn.show{display:flex}
.scroll-btn:hover{background:var(--glass3)}

/* ── BOTTOM NAV ── */
.bottom-nav{
  height:var(--nav-h);flex-shrink:0;
  display:flex;align-items:stretch;
  background:rgba(10,10,20,0.95);
  border-top:1px solid var(--border);
  backdrop-filter:blur(30px);
  padding-bottom:env(safe-area-inset-bottom);
}
.nav-btn{
  flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;
  gap:4px;border:none;background:none;cursor:pointer;
  color:var(--text3);transition:.15s;padding:4px 0;position:relative;
}
.nav-btn.active{color:var(--accent)}
.nav-btn:hover{color:var(--text2);background:var(--glass)}
.nav-icon{font-size:22px;line-height:1;transition:.15s}
.nav-btn.active .nav-icon{transform:scale(1.1)}
.nav-label{font-size:10px;font-weight:600;letter-spacing:.3px}
.nav-badge{
  position:absolute;top:6px;right:calc(50% - 18px);
  width:8px;height:8px;border-radius:50%;
  background:var(--red);border:2px solid var(--bg);
  display:none;
}
.nav-badge.show{display:block}

/* ── BADGE ── */
.badge{font-size:10px;padding:2px 6px;border-radius:5px;font-weight:600;white-space:nowrap}
.badge-developer{background:rgba(42,171,238,0.15);color:var(--accent)}
.badge-tester{background:rgba(168,85,247,0.15);color:var(--purple)}
.badge-support{background:rgba(249,115,22,0.15);color:var(--orange)}
.badge-premium{background:rgba(245,158,11,0.18);color:var(--premium)}

/* ── TOAST ── */
.toast{
  position:fixed;bottom:calc(var(--nav-h) + 14px);left:50%;transform:translateX(-50%);
  background:rgba(30,30,50,0.96);border:1px solid var(--border2);color:var(--text);
  padding:10px 20px;border-radius:20px;font-size:13px;font-weight:500;
  z-index:500;display:none;backdrop-filter:blur(20px);box-shadow:var(--shadow);
  white-space:nowrap;max-width:90%;text-overflow:ellipsis;overflow:hidden;
}

/* ── MODAL / OVERLAY ── */
.overlay{
  position:fixed;inset:0;background:rgba(0,0,0,0.72);
  backdrop-filter:blur(10px);z-index:100;
  display:none;align-items:flex-end;justify-content:center;
}
.overlay.show{display:flex}
.modal{
  background:rgba(12,12,22,0.98);border:1px solid var(--border2);
  border-radius:24px 24px 0 0;width:100%;max-width:540px;
  backdrop-filter:blur(40px);box-shadow:var(--shadow);
  animation:slideUp .25s ease;max-height:88vh;
  display:flex;flex-direction:column;overflow:hidden;
}
@keyframes slideUp{from{transform:translateY(30px);opacity:0}to{transform:translateY(0);opacity:1}}
.modal-hd{
  display:flex;align-items:center;padding:16px 18px 0;gap:12px;flex-shrink:0;
}
.modal-drag{width:40px;height:4px;border-radius:2px;background:var(--glass3);margin:0 auto 4px;flex-shrink:0}
.modal-title{font-size:17px;font-weight:700;flex:1}
.modal-x{
  width:30px;height:30px;border-radius:50%;border:none;
  background:var(--glass2);color:var(--text2);cursor:pointer;
  display:flex;align-items:center;justify-content:center;font-size:17px;transition:.2s;
}
.modal-x:hover{background:var(--glass3);color:var(--text)}
.modal-bd{padding:16px 18px;overflow-y:auto;flex:1}

/* ── PROFILE MODAL ── */
.prof-top{display:flex;align-items:center;gap:16px;margin-bottom:16px}
.prof-av{
  width:70px;height:70px;border-radius:50%;flex-shrink:0;
  display:flex;align-items:center;justify-content:center;
  font-size:28px;font-weight:700;color:#fff;
  box-shadow:0 0 0 3px rgba(255,255,255,0.1);
}
.prof-info h2{font-size:19px;font-weight:700;margin-bottom:5px;display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.prof-status-on{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--green)}
.prof-status-off{font-size:12px;color:var(--text3)}
.stat-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}
.stat-box{background:var(--glass);border:1px solid var(--border);border-radius:12px;padding:14px;text-align:center}
.stat-val{font-size:20px;font-weight:700;color:var(--accent)}
.stat-lbl{font-size:12px;color:var(--text2);margin-top:3px}
.dot-green{width:7px;height:7px;border-radius:50%;background:var(--green);animation:pulse 2s infinite;flex-shrink:0}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
/* gifts in profile */
.gifts-section{margin-top:16px}
.gifts-section h4{font-size:12px;font-weight:600;color:var(--text3);text-transform:uppercase;letter-spacing:.6px;margin-bottom:10px}
.gifts-grid{display:flex;flex-wrap:wrap;gap:8px}
.gift-card{
  background:var(--glass);border:1px solid var(--border);border-radius:12px;
  padding:10px 12px;display:flex;flex-direction:column;align-items:center;gap:4px;
  min-width:70px;text-align:center;
}
.gift-card-img{width:44px;height:44px;border-radius:8px;object-fit:cover}
.gift-card-emoji{font-size:36px;line-height:1}
.gift-card-name{font-size:11px;color:var(--text2);margin-top:2px}
.gift-card-from{font-size:10px;color:var(--text3)}
.gifts-empty{font-size:13px;color:var(--text3);text-align:center;padding:16px 0}
/* premium badge in profile */
.premium-badge{
  display:inline-flex;align-items:center;gap:4px;
  background:linear-gradient(135deg,rgba(245,158,11,0.2),rgba(249,115,22,0.15));
  border:1px solid rgba(245,158,11,0.3);border-radius:8px;
  padding:4px 10px;font-size:12px;color:var(--premium);font-weight:600;margin-top:6px;
}

/* ── SETTINGS MODAL ── */
.me-preview{
  display:flex;align-items:center;gap:12px;padding:14px;
  background:var(--glass);border:1px solid var(--border);
  border-radius:14px;margin-bottom:16px;
}
.me-info .me-name{font-size:14px;font-weight:600;display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.me-info .me-links{font-size:12px;color:var(--gold);margin-top:3px}
.settings-section{margin-bottom:16px}
.settings-section h4{font-size:11px;font-weight:600;color:var(--text3);text-transform:uppercase;letter-spacing:.8px;margin-bottom:10px}
.sett-item{
  display:flex;align-items:center;gap:12px;padding:11px 12px;
  border-radius:12px;cursor:pointer;transition:.15s;
  background:var(--glass);border:1px solid var(--border);margin-bottom:7px;
}
.sett-item:hover{background:var(--glass2)}
.sett-icon{font-size:18px;width:28px;text-align:center}
.sett-text{flex:1}
.sett-text span{display:block;font-size:14px;font-weight:500}
.sett-text small{font-size:12px;color:var(--text2)}
.sett-val{font-size:13px;color:var(--text2)}
.logout-btn{
  width:100%;padding:12px;border:1px solid rgba(255,71,87,0.3);
  background:rgba(255,71,87,0.08);border-radius:12px;
  color:var(--red);font-size:14px;font-weight:500;cursor:pointer;transition:.2s;
  margin-top:4px;
}
.logout-btn:hover{background:rgba(255,71,87,0.15)}
.premium-buy-btn{
  width:100%;padding:12px;border:none;border-radius:12px;
  background:linear-gradient(135deg,#f59e0b,#f97316);
  color:#fff;font-size:14px;font-weight:600;cursor:pointer;transition:.2s;
  margin-top:4px;box-shadow:0 4px 14px rgba(245,158,11,0.3);
}
.premium-buy-btn:hover{transform:translateY(-1px);box-shadow:0 6px 20px rgba(245,158,11,0.4)}
.premium-buy-btn:disabled{opacity:.6;cursor:not-allowed;transform:none}
.premium-active-box{
  background:linear-gradient(135deg,rgba(245,158,11,0.12),rgba(249,115,22,0.08));
  border:1px solid rgba(245,158,11,0.25);border-radius:12px;
  padding:14px;text-align:center;margin-top:4px;
}
.premium-active-box .pa-icon{font-size:28px;margin-bottom:4px}
.premium-active-box p{font-size:13px;color:var(--premium);font-weight:500}
.premium-active-box small{font-size:11px;color:var(--text3)}

/* ── ADMIN MODAL ── */
.admin-tabs{display:flex;background:rgba(0,0,0,0.3);border-radius:10px;padding:3px;margin-bottom:14px}
.admin-tab-btn{flex:1;padding:8px;text-align:center;border-radius:8px;cursor:pointer;font-size:13px;font-weight:500;color:var(--text2);transition:.2s;border:none;background:none}
.admin-tab-btn.active{background:var(--glass2);color:var(--text)}
.admin-tab-content{display:none}
.admin-tab-content.active{display:block}
.admin-stats{
  display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:14px;
}
.admin-stat{
  background:var(--glass);border:1px solid var(--border);border-radius:12px;
  padding:12px 8px;text-align:center;
}
.admin-stat-val{font-size:20px;font-weight:700;color:var(--accent)}
.admin-stat-val.red{color:var(--red)}
.admin-stat-val.green{color:var(--green)}
.admin-stat-lbl{font-size:11px;color:var(--text2);margin-top:2px}
.admin-search-wrap{position:relative;margin-bottom:12px}
.admin-search{
  width:100%;padding:10px 14px 10px 36px;
  background:var(--glass);border:1px solid var(--border2);
  border-radius:12px;color:var(--text);font-size:14px;outline:none;
}
.admin-search:focus{border-color:var(--accent)}
.admin-search::placeholder{color:var(--text3)}
.admin-search-ico{position:absolute;left:11px;top:50%;transform:translateY(-50%);font-size:16px;pointer-events:none}
.admin-notice{padding:10px 14px;border-radius:10px;font-size:13px;margin-bottom:10px;display:none;animation:fadeUp .2s ease}
.admin-notice.ok{background:rgba(46,213,115,0.1);color:var(--green);border:1px solid rgba(46,213,115,0.2)}
.admin-notice.err{background:rgba(255,71,87,0.1);color:var(--red);border:1px solid rgba(255,71,87,0.2)}
.admin-section-title{font-size:11px;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:.8px;padding:4px 2px 8px}
.admin-card{
  background:var(--glass);border:1px solid var(--border);border-radius:14px;
  padding:12px 14px;margin-bottom:8px;transition:.15s;
}
.admin-card:hover{border-color:var(--border2)}
.admin-card-top{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.admin-uname{font-weight:600;font-size:13px;display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.admin-meta{font-size:12px;color:var(--text3);margin-top:2px}
.admin-tags{display:flex;gap:5px;flex-wrap:wrap;margin-top:4px}
.tag{font-size:10px;padding:2px 7px;border-radius:5px;font-weight:600}
.tag-banned{background:rgba(255,71,87,0.15);color:var(--red)}
.tag-online{background:rgba(46,213,115,0.15);color:var(--green)}
.tag-premium{background:rgba(245,158,11,0.15);color:var(--premium)}
.admin-acts{display:flex;flex-wrap:wrap;gap:6px}
.abtn{padding:7px 12px;border-radius:9px;border:none;font-size:12px;font-weight:600;cursor:pointer;transition:.15s;display:flex;align-items:center;gap:4px}
.abtn-badge{background:rgba(42,171,238,0.12);color:var(--accent)}
.abtn-badge:hover{background:rgba(42,171,238,0.22)}
.abtn-links{background:rgba(255,215,0,0.12);color:var(--gold)}
.abtn-links:hover{background:rgba(255,215,0,0.22)}
.abtn-ban{background:rgba(255,71,87,0.12);color:var(--red)}
.abtn-ban:hover{background:rgba(255,71,87,0.22)}
.abtn-unban{background:rgba(46,213,115,0.12);color:var(--green)}
.abtn-unban:hover{background:rgba(46,213,115,0.22)}
.abtn-profile{background:var(--glass2);color:var(--text2)}
.abtn-profile:hover{background:var(--glass3)}
.admin-danger{margin-top:14px;padding-top:12px;border-top:1px solid var(--border)}
.admin-danger-title{font-size:11px;font-weight:700;color:var(--red);text-transform:uppercase;letter-spacing:.8px;margin-bottom:10px}
.abtn-danger{
  width:100%;padding:11px;border-radius:10px;border:1px solid rgba(255,71,87,0.25);
  background:rgba(255,71,87,0.08);color:var(--red);font-size:13px;
  font-weight:500;cursor:pointer;transition:.2s;margin-bottom:6px;
}
.abtn-danger:hover{background:rgba(255,71,87,0.18)}
.admin-empty{text-align:center;padding:30px;color:var(--text3);font-size:14px}
/* Gift admin */
.gift-add-form{background:var(--glass);border:1px solid var(--border);border-radius:14px;padding:14px;margin-bottom:14px}
.gift-add-form h4{font-size:13px;font-weight:600;margin-bottom:12px;color:var(--text2)}
.gift-form-row{display:flex;gap:8px;margin-bottom:8px;flex-wrap:wrap}
.gift-input{
  flex:1;min-width:100px;padding:9px 12px;
  background:rgba(0,0,0,0.3);border:1px solid var(--border2);
  border-radius:10px;color:var(--text);font-size:13px;outline:none;
}
.gift-input:focus{border-color:var(--accent)}
.gift-input::placeholder{color:var(--text3)}
.gift-add-btn{
  padding:9px 16px;border:none;border-radius:10px;
  background:linear-gradient(135deg,var(--accent),var(--accent2));
  color:#fff;font-size:13px;font-weight:600;cursor:pointer;transition:.2s;white-space:nowrap;
}
.gift-add-btn:hover{opacity:.9}
.gift-catalog-item{
  display:flex;align-items:center;gap:10px;
  background:var(--glass);border:1px solid var(--border);border-radius:12px;
  padding:10px 12px;margin-bottom:7px;
}
.gift-catalog-emoji{font-size:28px;line-height:1;flex-shrink:0}
.gift-catalog-img{width:36px;height:36px;border-radius:8px;object-fit:cover;flex-shrink:0}
.gift-catalog-info{flex:1;min-width:0}
.gift-catalog-name{font-size:13px;font-weight:600}
.gift-catalog-price{font-size:12px;color:var(--gold)}
.gift-del-btn{
  padding:5px 10px;border-radius:8px;border:1px solid rgba(255,71,87,0.25);
  background:rgba(255,71,87,0.08);color:var(--red);font-size:12px;font-weight:600;cursor:pointer;
}
.gift-del-btn:hover{background:rgba(255,71,87,0.2)}

/* ── SUB-MODAL ── */
.sub-overlay{
  position:fixed;inset:0;background:rgba(0,0,0,0.8);backdrop-filter:blur(10px);
  z-index:200;display:none;align-items:center;justify-content:center;padding:16px;
}
.sub-overlay.show{display:flex}
.sub-box{
  background:rgba(12,12,22,0.98);border:1px solid var(--border2);
  border-radius:18px;padding:20px;width:100%;max-width:340px;
  box-shadow:var(--shadow);animation:fadeUp .2s ease;max-height:80vh;overflow-y:auto;
}
.sub-box h3{font-size:16px;font-weight:700;margin-bottom:14px}
.badge-opts{display:flex;flex-direction:column;gap:8px}
.badge-opt{
  padding:12px;border-radius:10px;border:1px solid var(--border);
  background:var(--glass);cursor:pointer;transition:.15s;
  display:flex;align-items:center;gap:10px;font-size:14px;
}
.badge-opt:hover{background:var(--glass2);border-color:var(--accent)}
.links-in{
  width:100%;padding:12px 14px;margin-bottom:4px;
  background:var(--glass);border:1px solid var(--border2);
  border-radius:10px;color:var(--text);font-size:15px;outline:none;
}
.links-in:focus{border-color:var(--accent)}
.ban-in{
  width:100%;padding:12px 14px;margin-bottom:4px;
  background:var(--glass);border:1px solid var(--border2);
  border-radius:10px;color:var(--text);font-size:14px;outline:none;
}
.ban-in:focus{border-color:var(--red)}
.sub-acts{display:flex;gap:8px;margin-top:14px}
.sbtn{flex:1;padding:10px;border-radius:10px;border:none;font-size:14px;font-weight:600;cursor:pointer;transition:.2s}
.sbtn-ok{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff}
.sbtn-ok-red{background:linear-gradient(135deg,var(--red),#c0392b);color:#fff}
.sbtn-cancel{background:var(--glass2);color:var(--text2)}
.sbtn-cancel:hover{background:var(--glass3)}
/* gift picker */
.gift-pick-list{display:flex;flex-direction:column;gap:8px;margin-bottom:4px}
.gift-pick-item{
  display:flex;align-items:center;gap:12px;padding:10px 12px;
  border:1px solid var(--border);border-radius:12px;background:var(--glass);
  cursor:pointer;transition:.15s;
}
.gift-pick-item:hover{border-color:var(--gold);background:rgba(255,215,0,0.06)}
.gift-pick-emoji{font-size:28px;line-height:1;flex-shrink:0}
.gift-pick-img{width:36px;height:36px;border-radius:8px;object-fit:cover;flex-shrink:0}
.gift-pick-info{flex:1}
.gift-pick-name{font-size:14px;font-weight:600}
.gift-pick-price{font-size:12px;color:var(--gold);margin-top:2px}
.gift-pick-empty{text-align:center;color:var(--text3);padding:20px 0;font-size:13px}

/* ── AV COLORS ── */
.av,.ci-av,.msg-av,.prof-av,.me-av{display:flex;align-items:center;justify-content:center;font-weight:700;color:#fff}
.c0{background:linear-gradient(135deg,#3b82f6,#1d4ed8)}
.c1{background:linear-gradient(135deg,#8b5cf6,#6d28d9)}
.c2{background:linear-gradient(135deg,#ec4899,#be185d)}
.c3{background:linear-gradient(135deg,#f97316,#c2410c)}
.c4{background:linear-gradient(135deg,#10b981,#047857)}
.c5{background:linear-gradient(135deg,#06b6d4,#0e7490)}
.c6{background:linear-gradient(135deg,#f59e0b,#b45309)}
.c7{background:linear-gradient(135deg,#ef4444,#b91c1c)}
.fav-av{background:linear-gradient(135deg,#f59e0b,#f97316)!important}
</style>
</head>
<body>

<!-- ═══ AUTH PAGE ═══ -->
<div id="authPage" class="page">
  <div class="auth-card">
    <div class="auth-logo">
      <div class="auth-logo-icon">✈️</div>
      <h1>RetroGram</h1>
      <p>Общайся. Без границ.</p>
    </div>
    <div class="auth-tabs">
      <button class="auth-tab active" onclick="switchTab('login')">Войти</button>
      <button class="auth-tab" onclick="switchTab('register')">Создать аккаунт</button>
    </div>
    <form onsubmit="doAuth(event)">
      <div class="auth-field">
        <label for="authUser">Имя пользователя</label>
        <input id="authUser" type="text" placeholder="username" autocomplete="username" maxlength="32" required/>
      </div>
      <div class="auth-field">
        <label for="authPass">Пароль</label>
        <input id="authPass" type="password" placeholder="••••••••" autocomplete="current-password" minlength="4" required/>
      </div>
      <button class="auth-btn" id="authSubmitBtn" type="submit">Войти</button>
    </form>
    <div class="auth-error" id="authError"></div>
    <div class="reset-dialog" id="resetDialog">
      <p>🔑 Хотите сбросить аккаунт?<br><span style="font-size:12px;font-weight:400;color:var(--text2)">Аккаунт будет удалён — можно создать новый</span></p>
      <div class="reset-dialog-btns">
        <button class="reset-yes" onclick="confirmReset()">Да, сбросить</button>
        <button class="reset-no" onclick="cancelReset()">Нет</button>
      </div>
    </div>
  </div>
</div>

<!-- ═══ APP PAGE ═══ -->
<div id="appPage" class="page">

  <!-- Topbar -->
  <div class="topbar" id="topbar">
    <button class="back-btn" id="backBtn" onclick="goContacts()" style="display:none">‹</button>
    <div class="topbar-logo" id="topbarLogo" onclick="topbarClick()">
      <div class="topbar-logo-icon" id="topbarIcon">✈️</div>
      <div>
        <div class="topbar-name" id="topbarName">RetroGram</div>
        <div class="topbar-sub" id="topbarSub"></div>
      </div>
    </div>
  </div>

  <!-- Content -->
  <div class="content-area">

    <!-- CONTACTS VIEW -->
    <div class="view active" id="contactsView">
      <div class="contacts-search-wrap">
        <input class="contacts-search" id="contactsSearch" placeholder="🔍 Найти пользователя..." oninput="filterContacts()" autocomplete="off"/>
      </div>
      <div class="contacts-count" id="contactsCount"></div>
      <div class="contacts-list" id="contactsList"></div>
    </div>

    <!-- CHAT VIEW -->
    <div class="view" id="chatView">
      <div class="msgs-wrap" id="msgsWrap">
        <div class="msgs-inner" id="msgs">
          <div class="chat-empty">
            <div class="ce-icon">💬</div>
            <h3>Начните общение</h3>
            <p>Напишите первое сообщение</p>
          </div>
        </div>
      </div>
      <button class="scroll-btn" id="scrollBtn" onclick="scrollBot()">↓</button>
      <div class="typing-bar" id="typingBar"></div>
      <div class="input-bar">
        <button class="gift-chat-btn" id="giftChatBtn" onclick="openChatGiftPicker()" title="Отправить подарок">🎁</button>
        <div class="input-wrap">
          <textarea id="msgInput" placeholder="Сообщение..." rows="1" maxlength="500"></textarea>
          <span class="char-count" id="charCount">500</span>
        </div>
        <button class="send-btn" onclick="sendMsg()">➤</button>
      </div>
    </div>

  </div>

  <!-- Bottom Nav -->
  <nav class="bottom-nav">
    <button class="nav-btn active" id="navChats" onclick="navGo('chats')">
      <span class="nav-icon">💬</span>
      <span class="nav-label">Чаты</span>
    </button>
    <button class="nav-btn" id="navProfile" onclick="openProfile(me?.username)">
      <span class="nav-icon">👤</span>
      <span class="nav-label">Профиль</span>
    </button>
    <button class="nav-btn" id="navSettings" onclick="openSettings()">
      <span class="nav-icon">⚙️</span>
      <span class="nav-label">Настройки</span>
    </button>
    <button class="nav-btn" id="navAdmin" onclick="openAdmin()" style="display:none">
      <span class="nav-icon">👑</span>
      <span class="nav-label">Панель</span>
    </button>
  </nav>
</div>

<!-- TOAST -->
<div class="toast" id="toast"></div>

<!-- ═══ PROFILE MODAL ═══ -->
<div class="overlay" id="profileOverlay">
  <div class="modal">
    <div class="modal-drag"></div>
    <div class="modal-hd">
      <div class="modal-title">Профиль</div>
      <button class="modal-x" onclick="closeOverlay('profileOverlay')">✕</button>
    </div>
    <div class="modal-bd" id="profileBd"></div>
  </div>
</div>

<!-- ═══ SETTINGS MODAL ═══ -->
<div class="overlay" id="settingsOverlay">
  <div class="modal">
    <div class="modal-drag"></div>
    <div class="modal-hd">
      <div class="modal-title">Настройки</div>
      <button class="modal-x" onclick="closeOverlay('settingsOverlay')">✕</button>
    </div>
    <div class="modal-bd" id="settingsBd"></div>
  </div>
</div>

<!-- ═══ ADMIN MODAL ═══ -->
<div class="overlay" id="adminOverlay">
  <div class="modal">
    <div class="modal-drag"></div>
    <div class="modal-hd">
      <div class="modal-title">👑 Администратор</div>
      <button class="modal-x" onclick="closeOverlay('adminOverlay')">✕</button>
    </div>
    <div class="modal-bd">
      <div class="admin-tabs">
        <button class="admin-tab-btn active" onclick="switchAdminTab('users')">👥 Пользователи</button>
        <button class="admin-tab-btn" onclick="switchAdminTab('gifts')">🎁 Подарки</button>
      </div>
      <div class="admin-notice" id="adminNotice"></div>
      <!-- Users tab -->
      <div class="admin-tab-content active" id="adminTabUsers">
        <div class="admin-stats" id="adminStats"></div>
        <div class="admin-search-wrap">
          <span class="admin-search-ico">🔍</span>
          <input class="admin-search" id="adminSearch" placeholder="Поиск по нику..." oninput="filterAdminUsers()" autocomplete="off"/>
        </div>
        <div class="admin-section-title">Пользователи</div>
        <div id="adminList"></div>
        <div class="admin-danger">
          <div class="admin-danger-title">⚠️ Опасная зона</div>
          <button class="abtn-danger" onclick="adminClearAllDMs()">🗑️ Очистить все личные сообщения</button>
        </div>
      </div>
      <!-- Gifts tab -->
      <div class="admin-tab-content" id="adminTabGifts">
        <div class="gift-add-form">
          <h4>➕ Добавить подарок</h4>
          <div class="gift-form-row">
            <input class="gift-input" id="giftNameIn" placeholder="Название" maxlength="40"/>
            <input class="gift-input" id="giftEmojiIn" placeholder="Эмодзи 🎁" maxlength="10" style="max-width:90px"/>
          </div>
          <div class="gift-form-row">
            <input class="gift-input" id="giftImgIn" placeholder="URL фото (необязательно)"/>
            <input class="gift-input" id="giftPriceIn" type="number" placeholder="Цена" min="1" style="max-width:90px"/>
          </div>
          <div class="gift-form-row">
            <button class="gift-add-btn" onclick="adminAddGift()">Добавить подарок</button>
          </div>
        </div>
        <div class="admin-section-title">Каталог подарков</div>
        <div id="adminGiftList"></div>
      </div>
    </div>
  </div>
</div>

<!-- ═══ BADGE PICKER ═══ -->
<div class="sub-overlay" id="badgePicker">
  <div class="sub-box">
    <h3>🏅 Выдать значок</h3>
    <div class="badge-opts">
      <div class="badge-opt" onclick="pickBadge('developer')">
        <span style="color:var(--accent)">👨‍💻</span>
        <span>Разработчик</span>
        <span class="badge badge-developer" style="margin-left:auto">Dev</span>
      </div>
      <div class="badge-opt" onclick="pickBadge('tester')">
        <span style="color:var(--purple)">🧪</span>
        <span>Тестировщик</span>
        <span class="badge badge-tester" style="margin-left:auto">QA</span>
      </div>
      <div class="badge-opt" onclick="pickBadge('support')">
        <span style="color:var(--orange)">🛡️</span>
        <span>Поддержка</span>
        <span class="badge badge-support" style="margin-left:auto">Sup</span>
      </div>
      <div class="badge-opt" onclick="pickBadge(null)">
        <span>❌</span>
        <span>Убрать значок</span>
      </div>
    </div>
    <div class="sub-acts">
      <button class="sbtn sbtn-cancel" onclick="closeSub('badgePicker')">Отмена</button>
    </div>
  </div>
</div>

<!-- ═══ LINKS PICKER ═══ -->
<div class="sub-overlay" id="linksPicker">
  <div class="sub-box">
    <h3>💰 Установить Links</h3>
    <input class="links-in" type="number" id="linksVal" placeholder="Количество Links" min="0"/>
    <div class="sub-acts">
      <button class="sbtn sbtn-cancel" onclick="closeSub('linksPicker')">Отмена</button>
      <button class="sbtn sbtn-ok" onclick="confirmLinks()">Применить</button>
    </div>
  </div>
</div>

<!-- ═══ BAN PICKER ═══ -->
<div class="sub-overlay" id="banPicker">
  <div class="sub-box">
    <h3>🚫 Заблокировать</h3>
    <input class="ban-in" id="banReason" placeholder="Причина блокировки..." maxlength="100"/>
    <div class="sub-acts">
      <button class="sbtn sbtn-cancel" onclick="closeSub('banPicker')">Отмена</button>
      <button class="sbtn sbtn-ok-red" onclick="confirmBan()">Заблокировать</button>
    </div>
  </div>
</div>

<!-- ═══ GIFT PICKER ═══ -->
<div class="sub-overlay" id="giftPicker">
  <div class="sub-box">
    <h3>🎁 Отправить подарок</h3>
    <div class="gift-pick-list" id="giftPickList"></div>
    <div class="sub-acts">
      <button class="sbtn sbtn-cancel" onclick="closeSub('giftPicker')">Отмена</button>
    </div>
  </div>
</div>

<script src="/socket.io/socket.io.js"></script>
<script>
const socket = io();
let me = null, isAdmin = false, currentTab = 'login';
let badgeTarget = null, linksTarget = null, banTarget = null, giftTarget = null;
let allAdminUsers = [], allUsers = [], currentDM = null, currentProfileUser = null;
let atBottom = true;
let giftCatalogLocal = [];
let myLinks = 0, myPremium = false;
let pendingCreds = null, autoLoggingIn = false, loginFailCount = 0, resetUsername = null;
let giftFromChat = false;

const COLORS = ['c0','c1','c2','c3','c4','c5','c6','c7'];
function avColor(n){let h=0;for(let i=0;i<n.length;i++)h=(h*31+n.charCodeAt(i))&0xffff;return COLORS[h%8]}
function avLetter(n){return (n||'?').charAt(0).toUpperCase()}
function fmtTime(ts){return new Date(ts).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})}
function fmtDate(ts){return ts?new Date(ts).toLocaleDateString('ru',{day:'numeric',month:'long',year:'numeric'}):'—'}
function badgeHtml(b){
  if(!b)return'';
  const m={developer:{icon:'👨‍💻',cls:'badge-developer',lbl:'Dev'},tester:{icon:'🧪',cls:'badge-tester',lbl:'QA'},support:{icon:'🛡️',cls:'badge-support',lbl:'Sup'}};
  const d=m[b];return d?\`<span class="badge \${d.cls}">\${d.icon} \${d.lbl}</span>\`:'';
}
function premiumBadgeHtml(){return '<span class="badge badge-premium">⭐ Премиум</span>'}
function showToast(msg,ms=3000){
  const t=document.getElementById('toast');
  t.textContent=msg;t.style.display='block';
  clearTimeout(t._to);t._to=setTimeout(()=>t.style.display='none',ms);
}
function ar(el){el.style.height='auto';el.style.height=Math.min(el.scrollHeight,120)+'px'}

// ── PAGE SWITCH ──
function showPage(id){
  document.querySelectorAll('.page').forEach(p=>p.classList.remove('active'));
  document.getElementById(id).classList.add('active');
}
function showView(id){
  document.querySelectorAll('.view').forEach(v=>v.classList.remove('active'));
  document.getElementById(id).classList.add('active');
}

// ── AUTH ──
function switchTab(tab){
  currentTab=tab;
  document.querySelectorAll('.auth-tab').forEach((b,i)=>{
    b.classList.toggle('active',(tab==='login'&&i===0)||(tab==='register'&&i===1));
  });
  document.getElementById('authSubmitBtn').textContent=tab==='login'?'Войти':'Зарегистрироваться';
  document.getElementById('authSubmitBtn').disabled=false;
  document.getElementById('authError').style.display='none';
  if(typeof hideResetDialog==='function')hideResetDialog();
  if(tab!=='login'){loginFailCount=0;resetUsername=null;}
}
function doAuth(e){
  if(e)e.preventDefault();
  const u=document.getElementById('authUser').value.trim();
  const p=document.getElementById('authPass').value;
  if(!u||!p){showAuthErr('Заполните все поля');return}
  hideResetDialog();
  document.getElementById('authError').style.display='none';
  const btn=document.getElementById('authSubmitBtn');
  btn.disabled=true;btn.textContent='Загрузка...';
  pendingCreds=null;
  pendingCreds={u,p};
  socket.emit(currentTab,{username:u,password:p});
}
function showAuthErr(msg){
  const e=document.getElementById('authError');e.textContent=msg;e.style.display='block';
  const btn=document.getElementById('authSubmitBtn');
  btn.disabled=false;btn.textContent=currentTab==='login'?'Войти':'Зарегистрироваться';
}
function hideResetDialog(){
  document.getElementById('resetDialog').classList.remove('show');
}
function cancelReset(){
  loginFailCount=0;resetUsername=null;
  hideResetDialog();
}
function confirmReset(){
  if(!resetUsername)return;
  hideResetDialog();
  document.getElementById('authError').style.display='none';
  socket.emit('resetAccount',{username:resetUsername});
}
socket.on('accountReset',()=>{
  loginFailCount=0;resetUsername=null;
  localStorage.removeItem('rg_creds');
  pendingCreds=null;
  document.getElementById('authUser').value='';
  document.getElementById('authPass').value='';
  hideResetDialog();
  switchTab('register');
  showAuthErr('Аккаунт удалён — создайте новый');
  const e=document.getElementById('authError');
  e.style.background='rgba(42,171,238,0.1)';e.style.borderColor='rgba(42,171,238,0.3)';e.style.color='var(--accent)';
});
socket.on('authError',({message,code})=>{
  if(autoLoggingIn){
    localStorage.removeItem('rg_creds');
    autoLoggingIn=false;
    pendingCreds=null;
    const btn=document.getElementById('authSubmitBtn');
    btn.disabled=false;btn.textContent='Войти';
  }
  if(code==='WRONG_PASSWORD'&&currentTab==='login'){
    loginFailCount++;
    if(loginFailCount>=3){
      const u=document.getElementById('authUser').value.trim();
      resetUsername=u||null;
      document.getElementById('resetDialog').classList.add('show');
    }
  } else if(code!=='WRONG_PASSWORD'){
    loginFailCount=0;
    hideResetDialog();
  }
  showAuthErr(message);
});
socket.on('authSuccess',data=>{
  me=data;isAdmin=data.isAdmin;myLinks=data.links||0;myPremium=data.premium||false;
  loginFailCount=0;resetUsername=null;
  hideResetDialog();
  if(pendingCreds){localStorage.setItem('rg_creds',JSON.stringify(pendingCreds));pendingCreds=null;}
  autoLoggingIn=false;
  if(isAdmin)document.getElementById('navAdmin').style.display='flex';
  showPage('appPage');
  showView('contactsView');
  setTopbarContacts();
  socket.emit('getAllUsers');
  socket.emit('getGiftCatalog');
});
socket.on('kicked',()=>{localStorage.removeItem('rg_creds');showPage('authPage');showAuthErr('Выполнен вход с другого устройства')});
socket.on('banned',({reason})=>{localStorage.removeItem('rg_creds');showToast('🚫 Вы заблокированы: '+(reason||'без причины'),6000);setTimeout(()=>location.reload(),4000)});

// ── TOPBAR ──
function setTopbarContacts(){
  document.getElementById('backBtn').style.display='none';
  const icon=document.getElementById('topbarIcon');
  icon.textContent='✈️';
  icon.className='topbar-logo-icon';
  icon.style.fontSize='';icon.style.fontWeight='';
  document.getElementById('topbarName').innerHTML='RetroGram';
  document.getElementById('topbarSub').textContent='';
  document.getElementById('topbarSub').className='topbar-sub';
  document.getElementById('topbarLogo').style.cursor='default';
  setNavActive('navChats');
}
function setTopbarChat(user){
  document.getElementById('backBtn').style.display='flex';
  const icon=document.getElementById('topbarIcon');
  if(user.username==='__fav__'){
    icon.textContent='⭐';
    icon.className='topbar-logo-icon fav-av';
    icon.style.fontSize='18px';icon.style.fontWeight='700';
    document.getElementById('topbarName').innerHTML='Избранное';
    document.getElementById('topbarSub').textContent='Личные заметки';
    document.getElementById('topbarSub').className='topbar-sub';
    document.getElementById('topbarLogo').style.cursor='default';
  } else {
    icon.textContent=avLetter(user.username);
    icon.className=\`topbar-logo-icon \${avColor(user.username)}\`;
    icon.style.fontSize='16px';icon.style.fontWeight='700';
    const nameHtml=user.username+(user.badge?(' '+badgeHtml(user.badge)):'')+(user.premium?' '+premiumBadgeHtml():'');
    document.getElementById('topbarName').innerHTML=nameHtml;
    const sub=document.getElementById('topbarSub');
    if(user.online){sub.textContent='В сети';sub.className='topbar-sub on';}
    else{sub.textContent='Не в сети';sub.className='topbar-sub';}
    document.getElementById('topbarLogo').style.cursor='pointer';
  }
}
function topbarClick(){
  if(currentDM&&currentDM!=='__fav__')openProfile(currentDM);
}

// ── NAV ──
function setNavActive(id){
  document.querySelectorAll('.nav-btn').forEach(b=>b.classList.remove('active'));
  const el=document.getElementById(id);
  if(el)el.classList.add('active');
}
function navGo(tab){
  if(tab==='chats'){goContacts();}
}

// ── CONTACTS ──
function goContacts(){
  currentDM=null;
  showView('contactsView');
  setTopbarContacts();
  document.getElementById('contactsSearch').value='';
  document.getElementById('giftChatBtn').classList.remove('show');
  renderContacts([]);
}

socket.on('allUsers',list=>{
  allUsers=list;
  const me2=list.find(u=>u.username===me?.username);
  if(me2){myLinks=me2.links||0;myPremium=me2.premium||false;if(me)me.premium=myPremium;}
  if(!currentDM){
    const q=document.getElementById('contactsSearch').value.trim();
    renderContacts(q?filterUserList(q):[]);
  } else if(currentDM!=='__fav__'){
    const partner=list.find(u=>u.username===currentDM);
    if(partner)setTopbarChat(partner);
  }
});

socket.on('giftCatalog',list=>{giftCatalogLocal=list});
socket.on('favNewMessage',msg=>{
  if(currentDM==='__fav__'){clearChatEmpty();renderMsg(msg);if(atBottom)scrollBot();}
  else showToast('⭐ Избранное: '+msg.text.slice(0,50));
});

function filterUserList(q){
  return allUsers.filter(u=>u.username!==me?.username&&u.username.toLowerCase().includes(q.toLowerCase()));
}

function filterContacts(){
  const q=document.getElementById('contactsSearch').value.trim();
  renderContacts(q?filterUserList(q):[]);
}

function getConversationPartners(){
  // Users we've messaged (tracked via allUsers who have our DM keys)
  // Since we don't have this info on client, we track openedDMs
  return openedDMs;
}

// Track opened/received DMs
const openedDMs=new Set();

function renderContacts(searchResults){
  const cl=document.getElementById('contactsList');
  const cnt=document.getElementById('contactsCount');
  const q=document.getElementById('contactsSearch').value.trim();
  cl.innerHTML='';

  // Always show Избранное at top
  const favEl=document.createElement('div');
  favEl.className='contact-item fav-item';
  favEl.onclick=()=>openDM('__fav__');
  favEl.innerHTML=\`
    <div class="ci-av fav-av" style="width:46px;height:46px;border-radius:50%;font-size:22px;background:linear-gradient(135deg,#f59e0b,#f97316)">⭐</div>
    <div class="ci-info">
      <div class="ci-name">Избранное</div>
      <div class="ci-meta"><span>Личные заметки и уведомления</span></div>
    </div>
    <span class="ci-arrow">›</span>\`;
  cl.appendChild(favEl);

  if(q){
    // Search mode
    if(!searchResults.length){
      const empty=document.createElement('div');empty.className='contacts-empty';
      empty.innerHTML='<div class="ei">🔍</div><p>Пользователи не найдены</p>';
      cl.appendChild(empty);
      cnt.textContent='';
      return;
    }
    const label=document.createElement('div');label.className='contacts-section-label';label.textContent='Результаты поиска';cl.appendChild(label);
    const online=searchResults.filter(u=>u.online);
    const offline=searchResults.filter(u=>!u.online);
    const sorted=[...online,...offline];
    cnt.textContent=\`Найдено: \${sorted.length}\`;
    sorted.forEach(u=>cl.appendChild(makeContactEl(u)));
  } else {
    // Chats mode - show users from openedDMs
    const partners=[...openedDMs].map(u=>allUsers.find(x=>x.username===u)).filter(Boolean);
    if(!partners.length){
      const hint=document.createElement('div');hint.className='contacts-empty';
      hint.innerHTML='<div class="ei">🔍</div><p>Введите имя пользователя в поиск, чтобы начать переписку</p>';
      cl.appendChild(hint);
      cnt.textContent='';
      return;
    }
    const label=document.createElement('div');label.className='contacts-section-label';label.textContent='Переписки';cl.appendChild(label);
    const online=partners.filter(u=>u.online);
    const offline=partners.filter(u=>!u.online);
    [...online,...offline].forEach(u=>cl.appendChild(makeContactEl(u)));
    cnt.textContent=\`\${partners.length} \${partners.length===1?'переписка':partners.length<5?'переписки':'переписок'}\`;
  }
}

function makeContactEl(u){
  const d=document.createElement('div');d.className='contact-item';
  d.onclick=()=>openDM(u.username);
  d.innerHTML=\`
    <div class="ci-av \${avColor(u.username)}" style="width:46px;height:46px;border-radius:50%;font-size:18px">
      \${avLetter(u.username)}
      \${u.online?'<span class="av-dot-sm"></span>':''}
    </div>
    <div class="ci-info">
      <div class="ci-name">
        \${u.username}
        \${u.badge?badgeHtml(u.badge):''}
        \${u.premium?premiumBadgeHtml():''}
      </div>
      <div class="ci-meta">
        \${u.online?'<span style="color:var(--green)">В сети</span>':'<span>Не в сети</span>'}
      </div>
    </div>
    <span class="ci-arrow">›</span>\`;
  return d;
}

// ── DM CHAT ──
function openDM(username){
  currentDM=username;
  if(username!=='__fav__')openedDMs.add(username);
  showView('chatView');
  setNavActive('');
  if(username==='__fav__'){
    setTopbarChat({username:'__fav__'});
    document.getElementById('giftChatBtn').classList.remove('show');
  } else {
    const user=allUsers.find(u=>u.username===username)||{username,online:false};
    setTopbarChat(user);
    document.getElementById('giftChatBtn').classList.add('show');
  }
  document.getElementById('msgs').innerHTML=\`<div class="chat-empty"><div class="ce-icon">⏳</div><h3>Загрузка...</h3></div>\`;
  socket.emit('openDM',{username});
  document.getElementById('msgInput').focus();
}

socket.on('dmHistory',({with:partner,messages:msgs})=>{
  if(partner!==currentDM)return;
  const wrap=document.getElementById('msgs');
  wrap.innerHTML='';
  if(!msgs.length){
    const emptyText=partner==='__fav__'?'Здесь будут ваши заметки и уведомления':'Напишите первое сообщение '+partner;
    wrap.innerHTML=\`<div class="chat-empty"><div class="ce-icon">\${partner==='__fav__'?'⭐':'💬'}</div><h3>\${partner==='__fav__'?'Избранное':'Начните общение'}</h3><p>\${emptyText}</p></div>\`;
    return;
  }
  msgs.forEach(m=>renderMsg(m));
  scrollBot();
});

socket.on('dmMessage',msg=>{
  const isMine=msg.from===me?.username;
  const isCurrentChat=(msg.to===currentDM)||(msg.from===currentDM)||(msg.to==='__fav__'&&currentDM==='__fav__')||(isMine&&msg.to===currentDM);
  if(!isCurrentChat){
    if(!isMine){
      if(msg.from!=='__system__')showToast(\`💬 \${msg.from}: \${msg.text.slice(0,40)}\`);
      openedDMs.add(msg.from);
    }
    return;
  }
  clearChatEmpty();
  renderMsg(msg);
  if(atBottom)scrollBot();
  else document.getElementById('scrollBtn').classList.add('show');
});

function clearChatEmpty(){const w=document.querySelector('#msgs .chat-empty');if(w)w.remove()}

function renderMsg(msg){
  const wrap=document.getElementById('msgs');
  if(msg.type==='system'){
    const row=document.createElement('div');row.className='msg-system';
    row.innerHTML=\`<div class="msg-system-bubble">\${msg.text}</div>\`;
    wrap.appendChild(row);return;
  }
  if(msg.type==='gift'){
    const own=me&&msg.from===me.username;
    const row=document.createElement('div');row.className='msg'+(own?' own':'');
    const av=document.createElement('div');
    av.className=\`msg-av \${avColor(msg.from)}\`;
    av.style.cssText='width:34px;height:34px;border-radius:50%;font-size:13px';
    av.textContent=avLetter(msg.from);
    const head=document.createElement('div');head.className='msg-head';
    if(!own){const sn=document.createElement('span');sn.className='msg-sender';sn.textContent=msg.from;head.appendChild(sn);}
    const tm=document.createElement('span');tm.className='msg-time';tm.textContent=fmtTime(msg.timestamp);
    head.appendChild(tm);
    const imgHtml=msg.giftImageUrl
      ?\`<img class="gift-img-sm" src="\${msg.giftImageUrl}" onerror="this.style.display='none';this.nextElementSibling.style.display='block'"/><span class="gift-emoji-sm" style="display:none">\${msg.giftEmoji||'🎁'}</span>\`
      :\`<span class="gift-emoji-sm">\${msg.giftEmoji||'🎁'}</span>\`;
    const bbl=document.createElement('div');bbl.className='bubble bubble-gift';
    bbl.innerHTML=\`\${imgHtml}<div class="gift-info-sm"><div class="gift-name-sm">\${msg.giftName||'Подарок'}</div><div class="gift-from-sm">\${own?'Вы отправили':'Получен подарок'}</div></div>\`;
    const body=document.createElement('div');body.className='msg-body';
    body.appendChild(head);body.appendChild(bbl);
    if(!own)row.appendChild(av);row.appendChild(body);if(own)row.appendChild(av);
    wrap.appendChild(row);return;
  }
  // Regular message
  const own=me&&msg.from===me.username;
  const av=document.createElement('div');
  av.className=\`msg-av \${avColor(msg.from)}\`;
  av.style.cssText='width:34px;height:34px;border-radius:50%;font-size:13px';
  av.textContent=avLetter(msg.from);
  const head=document.createElement('div');head.className='msg-head';
  if(!own&&msg.from!=='__system__'){
    const sn=document.createElement('span');sn.className='msg-sender';sn.textContent=msg.from;
    head.appendChild(sn);
  }
  const tm=document.createElement('span');tm.className='msg-time';tm.textContent=fmtTime(msg.timestamp);
  head.appendChild(tm);
  const bbl=document.createElement('div');bbl.className='bubble';bbl.textContent=msg.text;
  const body=document.createElement('div');body.className='msg-body';
  body.appendChild(head);body.appendChild(bbl);
  const row=document.createElement('div');row.className='msg'+(own?' own':'');
  if(!own)row.appendChild(av);row.appendChild(body);if(own)row.appendChild(av);
  wrap.appendChild(row);
}

// ── SCROLL ──
const msgsWrap=document.getElementById('msgsWrap');
msgsWrap.addEventListener('scroll',()=>{
  const d=msgsWrap.scrollHeight-msgsWrap.scrollTop-msgsWrap.clientHeight;
  atBottom=d<80;
  document.getElementById('scrollBtn').classList.toggle('show',!atBottom&&d>100);
});
function scrollBot(){msgsWrap.scrollTop=msgsWrap.scrollHeight;atBottom=true;document.getElementById('scrollBtn').classList.remove('show')}

// ── TYPING ──
let typTimeout=null;
const inp=document.getElementById('msgInput');
inp.addEventListener('input',()=>{
  ar(inp);
  const l=inp.value.length;
  const cc=document.getElementById('charCount');cc.textContent=500-l;cc.className='char-count'+(l>450?' warn':'');
  if(currentDM&&currentDM!=='__fav__'){socket.emit('dmTyping',{to:currentDM,isTyping:true});clearTimeout(typTimeout);typTimeout=setTimeout(()=>socket.emit('dmTyping',{to:currentDM,isTyping:false}),2000);}
});
inp.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();sendMsg()}});
socket.on('dmTypingUpdate',({from,isTyping})=>{
  if(from!==currentDM)return;
  const bar=document.getElementById('typingBar');
  if(!isTyping){bar.innerHTML='';return}
  bar.innerHTML=\`<div class="tdots"><span></span><span></span><span></span></div><span>\${from} печатает...</span>\`;
});

// ── SEND ──
function sendMsg(){
  if(!currentDM)return;
  const t=inp.value.trim();if(!t)return;
  socket.emit('sendDM',{to:currentDM,text:t});
  inp.value='';inp.style.height='auto';
  document.getElementById('charCount').textContent='500';
  if(currentDM!=='__fav__'){socket.emit('dmTyping',{to:currentDM,isTyping:false});clearTimeout(typTimeout);}
}
socket.on('rateLimit',()=>showToast('⚠️ Подождите, слишком много сообщений!'));

// ── OVERLAYS ──
function openOverlay(id){document.getElementById(id).classList.add('show')}
function closeOverlay(id){document.getElementById(id).classList.remove('show')}
document.querySelectorAll('.overlay').forEach(o=>o.addEventListener('click',e=>{if(e.target===o)closeOverlay(o.id)}));

// ── PROFILE ──
function openProfile(username){
  if(!username||username==='__fav__')return;
  currentProfileUser=username;
  document.getElementById('profileBd').innerHTML='<div style="text-align:center;padding:30px;color:var(--text3)">Загрузка...</div>';
  openOverlay('profileOverlay');
  socket.emit('getProfile',{username});
}
function startDMFromProfile(){
  if(!currentProfileUser)return;
  closeOverlay('profileOverlay');
  openDM(currentProfileUser);
}
function openGiftPickerFromProfile(){
  if(!currentProfileUser)return;
  giftTarget=currentProfileUser;
  renderGiftPicker();
  openSub('giftPicker');
}
socket.on('profileData',data=>{
  if(!data){document.getElementById('profileBd').innerHTML='<p style="color:var(--text3)">Пользователь не найден</p>';return}
  const isMe=me&&data.username===me.username;
  const gifts=data.giftsReceived||[];
  let giftsHtml='';
  if(gifts.length){
    const gCards=gifts.slice(-20).reverse().map(g=>{
      const imgPart=g.giftImageUrl
        ?\`<img class="gift-card-img" src="\${g.giftImageUrl}" onerror="this.style.display='none';this.nextElementSibling.style.display='block'"/><span class="gift-card-emoji" style="display:none">\${g.giftEmoji||'🎁'}</span>\`
        :\`<span class="gift-card-emoji">\${g.giftEmoji||'🎁'}</span>\`;
      return\`<div class="gift-card">\${imgPart}<div class="gift-card-name">\${g.giftName||'Подарок'}</div><div class="gift-card-from">от \${g.fromUsername}</div></div>\`;
    }).join('');
    giftsHtml=\`<div class="gifts-section"><h4>🎁 Подарки (\${gifts.length})</h4><div class="gifts-grid">\${gCards}</div></div>\`;
  } else {
    giftsHtml=\`<div class="gifts-section"><h4>🎁 Подарки</h4><div class="gifts-empty">Нет подарков</div></div>\`;
  }
  document.getElementById('profileBd').innerHTML=\`
    <div class="prof-top">
      <div class="prof-av \${avColor(data.username)}" style="width:70px;height:70px;font-size:28px;border-radius:50%">\${avLetter(data.username)}</div>
      <div class="prof-info">
        <h2>\${data.username}\${data.badge?badgeHtml(data.badge):''}</h2>
        \${data.premium?'<div class="premium-badge">⭐ Премиум</div>':''}
        \${data.online
          ?'<div class="prof-status-on" style="margin-top:6px"><span class="dot-green"></span>В сети</div>'
          :'<div class="prof-status-off" style="margin-top:6px">Не в сети</div>'}
        \${data.banned?'<div style="color:var(--red);font-size:12px;margin-top:4px">🚫 Заблокирован</div>':''}
      </div>
    </div>
    <div class="stat-grid">
      <div class="stat-box"><div class="stat-val">\${data.links||0}</div><div class="stat-lbl">💰 Links</div></div>
      <div class="stat-box"><div class="stat-val" style="font-size:13px">\${fmtDate(data.registered)}</div><div class="stat-lbl">📅 Регистрация</div></div>
    </div>
    \${giftsHtml}
    \${!isMe?\`<div style="margin-top:14px;display:flex;gap:8px">
      <button onclick="startDMFromProfile()" style="flex:1;padding:12px;border-radius:12px;border:none;background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;font-size:14px;font-weight:600;cursor:pointer">💬 Написать</button>
      <button onclick="openGiftPickerFromProfile()" style="padding:12px 16px;border-radius:12px;border:1px solid rgba(255,215,0,0.3);background:rgba(255,215,0,0.08);color:var(--gold);font-size:14px;font-weight:600;cursor:pointer">🎁 Подарок</button>
    </div>\`:''}
  \`;
});

// ── GIFT PICKER ──
function renderGiftPicker(){
  const list=document.getElementById('giftPickList');list.innerHTML='';
  if(!giftCatalogLocal.length){
    list.innerHTML='<div class="gift-pick-empty">Нет доступных подарков</div>';return;
  }
  giftCatalogLocal.forEach(g=>{
    const d=document.createElement('div');d.className='gift-pick-item';
    const imgHtml=g.imageUrl
      ?\`<img class="gift-pick-img" src="\${g.imageUrl}" onerror="this.style.display='none';this.nextElementSibling.style.display='block'"/><span class="gift-pick-emoji" style="display:none">\${g.emoji||'🎁'}</span>\`
      :\`<span class="gift-pick-emoji">\${g.emoji||'🎁'}</span>\`;
    d.innerHTML=\`\${imgHtml}<div class="gift-pick-info"><div class="gift-pick-name">\${g.name}</div><div class="gift-pick-price">💰 \${g.price} Links</div></div>\`;
    d.onclick=()=>confirmSendGift(g.id,g.name,g.price);
    list.appendChild(d);
  });
}
function openChatGiftPicker(){
  if(!currentDM||currentDM==='__fav__')return;
  giftTarget=currentDM;
  giftFromChat=true;
  renderGiftPicker();
  openSub('giftPicker');
}
function confirmSendGift(giftId,giftName,price){
  if(!confirm(\`Отправить «\${giftName}» за \${price} Links?\`))return;
  closeSub('giftPicker');
  if(!giftFromChat)closeOverlay('profileOverlay');
  giftFromChat=false;
  socket.emit('sendGift',{to:giftTarget,giftId});
}
socket.on('giftResult',({ok,text,links})=>{
  showToast(ok?('🎁 '+text):('❌ '+text));
  if(ok&&links!==undefined){myLinks=links;if(me)me.links=links;}
});
socket.on('giftCatalog',list=>{giftCatalogLocal=list});

// ── PREMIUM ──
socket.on('premiumResult',({ok,text,links})=>{
  showToast(ok?('⭐ '+text):('❌ '+text));
  if(ok){myPremium=true;if(me)me.premium=true;if(links!==undefined){myLinks=links;if(me)me.links=links;}}
  closeOverlay('settingsOverlay');
});

// ── SETTINGS ──
function openSettings(){
  if(!me)return;
  const u=allUsers.find(u=>u.username===me.username)||me;
  const isPrem=u.premium||myPremium;
  const lnk=u.links!==undefined?u.links:myLinks;
  document.getElementById('settingsBd').innerHTML=\`
    <div class="me-preview">
      <div class="av \${avColor(me.username)}" style="width:46px;height:46px;border-radius:50%;font-size:18px;flex-shrink:0">\${avLetter(me.username)}</div>
      <div class="me-info">
        <div class="me-name">\${me.username}\${(u.badge||me.badge)?badgeHtml(u.badge||me.badge):''}\${isPrem?(' '+premiumBadgeHtml()):''}</div>
        <div class="me-links">💰 \${lnk} Links</div>
      </div>
    </div>
    <div class="settings-section">
      <h4>Премиум</h4>
      \${isPrem?\`<div class="premium-active-box"><div class="pa-icon">⭐</div><p>Премиум активен!</p><small>Наслаждайтесь привилегиями</small></div>\`
        :\`<div class="sett-item" style="cursor:default">
          <div class="sett-icon">⭐</div>
          <div class="sett-text"><span>Премиум-подписка</span><small>Особый значок и статус</small></div>
          <div class="sett-val" style="color:var(--gold)">\${100} Links</div>
        </div>
        <button class="premium-buy-btn" onclick="buyPremium()" \${lnk<100?'disabled title="Недостаточно Links"':''}>⭐ Купить Премиум за 100 Links</button>\`}
    </div>
    <div class="settings-section">
      <h4>Аккаунт</h4>
      <div class="sett-item" onclick="openProfile(me.username);closeOverlay('settingsOverlay')">
        <div class="sett-icon">👤</div>
        <div class="sett-text"><span>Мой профиль</span><small>Посмотреть публичный профиль</small></div>
        <div class="sett-val">›</div>
      </div>
      <div class="sett-item">
        <div class="sett-icon">💰</div>
        <div class="sett-text"><span>Links</span><small>Виртуальная валюта</small></div>
        <div class="sett-val" style="color:var(--gold)">\${lnk}</div>
      </div>
      <div class="sett-item">
        <div class="sett-icon">🏅</div>
        <div class="sett-text"><span>Значок</span><small>Ваш статус</small></div>
        <div class="sett-val">\${(u.badge||me.badge)||'Нет'}</div>
      </div>
    </div>
    <div class="settings-section">
      <h4>Приложение</h4>
      <div class="sett-item">
        <div class="sett-icon">✈️</div>
        <div class="sett-text"><span>RetroGram</span><small>Версия 3.0.0</small></div>
      </div>
    </div>
    <button class="logout-btn" onclick="logout()">🚪 Выйти из аккаунта</button>\`;
  openOverlay('settingsOverlay');
}
function buyPremium(){
  if(confirm('Купить Премиум за 100 Links?'))socket.emit('buyPremium');
}
function logout(){localStorage.removeItem('rg_creds');socket.disconnect();location.reload()}

// ── ADMIN ──
let currentAdminTab='users';
function switchAdminTab(tab){
  currentAdminTab=tab;
  document.querySelectorAll('.admin-tab-btn').forEach((b,i)=>b.classList.toggle('active',(tab==='users'&&i===0)||(tab==='gifts'&&i===1)));
  document.getElementById('adminTabUsers').classList.toggle('active',tab==='users');
  document.getElementById('adminTabGifts').classList.toggle('active',tab==='gifts');
  if(tab==='gifts')socket.emit('admin_getGifts');
}
function openAdmin(){
  if(!isAdmin)return;
  socket.emit('admin_getUsers');
  openOverlay('adminOverlay');
}
socket.on('adminUserList',list=>{
  allAdminUsers=list;
  renderAdminStats(list);
  filterAdminUsers();
});
function renderAdminStats(list){
  const total=list.length;
  const online=list.filter(u=>u.online).length;
  const banned=list.filter(u=>u.banned).length;
  document.getElementById('adminStats').innerHTML=\`
    <div class="admin-stat"><div class="admin-stat-val">\${total}</div><div class="admin-stat-lbl">Всего</div></div>
    <div class="admin-stat"><div class="admin-stat-val green">\${online}</div><div class="admin-stat-lbl">В сети</div></div>
    <div class="admin-stat"><div class="admin-stat-val red">\${banned}</div><div class="admin-stat-lbl">Забанено</div></div>\`;
}
function filterAdminUsers(){
  const q=(document.getElementById('adminSearch')?.value||'').toLowerCase();
  renderAdminList(allAdminUsers.filter(u=>u.username.toLowerCase().includes(q)));
}
function renderAdminList(list){
  const ul=document.getElementById('adminList');ul.innerHTML='';
  if(!list.length){ul.innerHTML='<div class="admin-empty">Пользователи не найдены</div>';return}
  const sorted=[...list].sort((a,b)=>{
    if(a.online&&!b.online)return-1;if(!a.online&&b.online)return 1;
    if(a.banned&&!b.banned)return 1;if(!a.banned&&b.banned)return-1;
    return a.username.localeCompare(b.username);
  });
  sorted.forEach(u=>{
    const d=document.createElement('div');d.className='admin-card';
    const isAdminUser=u.username===me?.username;
    const banBtn=u.banned
      ?\`<button class="abtn abtn-unban" onclick="adminAction('admin_unban','\${u.username}')">✅ Разбанить</button>\`
      :(!isAdminUser?\`<button class="abtn abtn-ban" onclick="openBanPicker('\${u.username}')">🚫 Забанить</button>\`:'');
    d.innerHTML=\`
      <div class="admin-card-top">
        <div class="av \${avColor(u.username)}" style="width:38px;height:38px;border-radius:50%;font-size:15px;flex-shrink:0">\${avLetter(u.username)}</div>
        <div style="flex:1;min-width:0">
          <div class="admin-uname">
            \${u.username}
            \${isAdminUser?'<span class="badge badge-developer">Admin</span>':''}
            \${u.badge&&!isAdminUser?badgeHtml(u.badge):''}
            \${u.premium?premiumBadgeHtml():''}
          </div>
          <div class="admin-tags">
            \${u.online?'<span class="tag tag-online">В сети</span>':'<span style="font-size:10px;color:var(--text3)">Не в сети</span>'}
            \${u.banned?'<span class="tag tag-banned">Забанен</span>':''}
            \${u.premium?'<span class="tag tag-premium">⭐ Премиум</span>':''}
          </div>
          <div class="admin-meta">💰 \${u.links||0} Links\${u.banned&&u.banReason?' · '+u.banReason:''}</div>
        </div>
      </div>
      <div class="admin-acts">
        <button class="abtn abtn-profile" onclick="openProfile('\${u.username}')">👤 Профиль</button>
        \${!isAdminUser?\`<button class="abtn abtn-badge" onclick="openBadgePicker('\${u.username}')">🏅 Значок</button>\`:''}
        <button class="abtn abtn-links" onclick="openLinksPicker('\${u.username}')">💰 Links</button>
        \${banBtn}
      </div>\`;
    ul.appendChild(d);
  });
}
function adminAction(ev,username,extra){
  socket.emit(ev,{username,...(extra||{})});
}
socket.on('adminMsg',({ok,text})=>{
  const el=document.getElementById('adminNotice');
  el.className='admin-notice '+(ok?'ok':'err');
  el.textContent=(ok?'✅ ':'❌ ')+text;
  el.style.display='block';
  clearTimeout(el._to);el._to=setTimeout(()=>el.style.display='none',3500);
  if(currentAdminTab==='users')socket.emit('admin_getUsers');
  else socket.emit('admin_getGifts');
});
function adminClearAllDMs(){
  if(confirm('Очистить ВСЕ личные переписки? Это нельзя отменить.'))socket.emit('admin_clearDMs',{username:''});
}

// ── ADMIN GIFTS ──
function adminAddGift(){
  const name=document.getElementById('giftNameIn').value.trim();
  const emoji=document.getElementById('giftEmojiIn').value.trim()||'🎁';
  const imageUrl=document.getElementById('giftImgIn').value.trim();
  const price=parseInt(document.getElementById('giftPriceIn').value)||10;
  if(!name)return showToast('❌ Введите название подарка');
  socket.emit('admin_addGift',{name,emoji,imageUrl,price});
  document.getElementById('giftNameIn').value='';
  document.getElementById('giftEmojiIn').value='';
  document.getElementById('giftImgIn').value='';
  document.getElementById('giftPriceIn').value='';
}
socket.on('adminGiftList',list=>{
  giftCatalogLocal=list;
  renderAdminGifts(list);
});
function renderAdminGifts(list){
  const el=document.getElementById('adminGiftList');if(!el)return;
  el.innerHTML='';
  if(!list.length){el.innerHTML='<div class="admin-empty">Нет подарков в каталоге</div>';return;}
  list.forEach(g=>{
    const d=document.createElement('div');d.className='gift-catalog-item';
    const imgHtml=g.imageUrl
      ?\`<img class="gift-catalog-img" src="\${g.imageUrl}" onerror="this.style.display='none';this.nextElementSibling.style.display='block'"/><span class="gift-catalog-emoji" style="display:none">\${g.emoji||'🎁'}</span>\`
      :\`<span class="gift-catalog-emoji">\${g.emoji||'🎁'}</span>\`;
    d.innerHTML=\`\${imgHtml}
      <div class="gift-catalog-info">
        <div class="gift-catalog-name">\${g.name}</div>
        <div class="gift-catalog-price">💰 \${g.price} Links</div>
      </div>
      <button class="gift-del-btn" onclick="adminRemoveGift('\${g.id}','\${g.name}')">🗑️ Удалить</button>\`;
    el.appendChild(d);
  });
}
function adminRemoveGift(id,name){
  if(confirm(\`Удалить подарок «\${name}»?\`))socket.emit('admin_removeGift',{id});
}

// ── BADGE PICKER ──
function openBadgePicker(username){badgeTarget=username;openSub('badgePicker')}
function pickBadge(badge){
  if(!badgeTarget)return;
  socket.emit('admin_setBadge',{username:badgeTarget,badge});
  closeSub('badgePicker');badgeTarget=null;
}

// ── LINKS PICKER ──
function openLinksPicker(username){linksTarget=username;document.getElementById('linksVal').value='';openSub('linksPicker')}
function confirmLinks(){
  if(!linksTarget)return;
  const amount=Math.max(0,parseInt(document.getElementById('linksVal').value)||0);
  socket.emit('admin_setLinks',{username:linksTarget,amount});
  closeSub('linksPicker');linksTarget=null;
}
document.getElementById('linksVal').addEventListener('keydown',e=>{if(e.key==='Enter')confirmLinks()});

// ── BAN PICKER ──
function openBanPicker(username){banTarget=username;document.getElementById('banReason').value='';openSub('banPicker')}
function confirmBan(){
  if(!banTarget)return;
  const reason=document.getElementById('banReason').value.trim()||'нарушение правил';
  socket.emit('admin_ban',{username:banTarget,reason});
  closeSub('banPicker');banTarget=null;
}
document.getElementById('banReason').addEventListener('keydown',e=>{if(e.key==='Enter')confirmBan()});

function openSub(id){document.getElementById(id).classList.add('show')}
function closeSub(id){document.getElementById(id).classList.remove('show')}
document.querySelectorAll('.sub-overlay').forEach(s=>s.addEventListener('click',e=>{if(e.target===s)s.classList.remove('show')}));
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'){
    document.querySelectorAll('.sub-overlay.show').forEach(m=>m.classList.remove('show'));
    document.querySelectorAll('.overlay.show').forEach(m=>m.classList.remove('show'));
  }
});

// ── INIT ──
(function(){
  const saved=JSON.parse(localStorage.getItem('rg_creds')||'null');
  if(saved&&saved.u&&saved.p){
    autoLoggingIn=true;
    pendingCreds=saved;
    showPage('authPage');
    document.getElementById('authSubmitBtn').disabled=true;
    document.getElementById('authSubmitBtn').textContent='Авто-вход...';
    socket.emit('login',{username:saved.u,password:saved.p});
  } else {
    showPage('authPage');
  }
})();
</script>
</body>
</html>`;

app.get('/', (req, res) => res.send(HTML));
app.get('/favicon.ico', (req, res) => res.status(204).end());

server.listen(PORT, '0.0.0.0', () => {
  console.log(`✈️  RetroGram v3 запущен на порту ${PORT}`);
  console.log(`👑 Администратор: ${ADMIN_USERNAME}`);
});
