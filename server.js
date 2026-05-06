const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 5000;
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'RetroGramAdmin';

const MAX_MESSAGES = 200;
const MAX_MSG_LENGTH = 500;
const RATE_COUNT = 5;
const RATE_WINDOW = 3000;

// In-memory storage
const users = {};        // { username: { password, badge, links, banned, banReason, registered } }
const onlineUsers = {};  // { socketId: username }
const messages = [];     // last 200 messages
const rateLimitMap = {};
const typingUsers = new Set();

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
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
  const list = Object.values(onlineUsers).map(u => ({
    username: u,
    badge: users[u]?.badge || null,
    links: users[u]?.links || 0,
  }));
  io.emit('userList', list);
}

function addMsg(msg) {
  messages.push(msg);
  if (messages.length > MAX_MESSAGES) messages.shift();
}

function getAdminUserList() {
  return Object.entries(users).map(([u, d]) => ({
    username: u,
    badge: d.badge,
    links: d.links,
    banned: d.banned,
    banReason: d.banReason,
    online: Object.values(onlineUsers).includes(u),
  }));
}

function loginUser(socket, username) {
  if (users[username]?.banned) {
    return socket.emit('authError', { message: `Вы заблокированы: ${users[username].banReason || 'без причины'}` });
  }
  // Kick existing session
  const existing = [...io.sockets.sockets.values()].find(s => s.id !== socket.id && onlineUsers[s.id] === username);
  if (existing) {
    existing.emit('kicked', {});
    delete onlineUsers[existing.id];
  }
  onlineUsers[socket.id] = username;
  socket.emit('authSuccess', {
    username,
    badge: users[username]?.badge || null,
    links: users[username]?.links || 0,
    isAdmin: username === ADMIN_USERNAME,
  });
  socket.emit('messageHistory', messages);
  const sys = { id: crypto.randomUUID(), type: 'system', text: `${username} присоединился к чату`, timestamp: Date.now() };
  addMsg(sys);
  io.emit('systemMessage', sys);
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
    users[u] = { password: hashPwd(p), badge: null, links: 0, banned: false, banReason: '', registered: Date.now() };
    loginUser(socket, u);
  });

  socket.on('login', ({ username, password }) => {
    const u = escapeHtml(String(username || '').trim()).slice(0, 32);
    if (!users[u]) return socket.emit('authError', { message: 'Пользователь не найден' });
    if (users[u].password !== hashPwd(String(password || ''))) return socket.emit('authError', { message: 'Неверный пароль' });
    loginUser(socket, u);
  });

  socket.on('sendMessage', ({ text }) => {
    const username = onlineUsers[socket.id];
    if (!username) return;
    if (users[username]?.banned) return socket.emit('banned', { reason: users[username].banReason });
    if (!checkRate(socket.id)) return socket.emit('rateLimit', {});
    const safe = escapeHtml(String(text || '').trim()).slice(0, MAX_MSG_LENGTH);
    if (!safe) return;
    const msg = {
      id: crypto.randomUUID(), type: 'message', username, text: safe,
      timestamp: Date.now(), badge: users[username]?.badge || null, links: users[username]?.links || 0,
    };
    addMsg(msg);
    io.emit('message', msg);
  });

  socket.on('typing', isTyping => {
    const u = onlineUsers[socket.id];
    if (!u) return;
    if (isTyping) typingUsers.add(u);
    else typingUsers.delete(u);
    io.emit('typingUpdate', [...typingUsers]);
  });

  socket.on('getProfile', ({ username }) => {
    if (!users[username]) return socket.emit('profileData', null);
    socket.emit('profileData', {
      username, badge: users[username].badge, links: users[username].links,
      registered: users[username].registered, online: Object.values(onlineUsers).includes(username),
      banned: users[username].banned,
    });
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
    users[username].banned = false;
    users[username].banReason = '';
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

  socket.on('admin_clearChat', () => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    messages.length = 0;
    io.emit('chatCleared');
    socket.emit('adminMsg', { ok: true, text: 'Чат очищен' });
  });

  socket.on('disconnect', () => {
    const u = onlineUsers[socket.id];
    if (u) {
      typingUsers.delete(u);
      io.emit('typingUpdate', [...typingUsers]);
      delete onlineUsers[socket.id];
      delete rateLimitMap[socket.id];
      const sys = { id: crypto.randomUUID(), type: 'system', text: `${u} покинул чат`, timestamp: Date.now() };
      addMsg(sys);
      io.emit('systemMessage', sys);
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
}
html,body{height:100%;width:100%;overflow:hidden;
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;
  background:var(--bg);color:var(--text)}
::-webkit-scrollbar{width:4px}
::-webkit-scrollbar-thumb{background:var(--glass3);border-radius:4px}

/* ── PAGE SWITCHING ── */
.page{display:none;width:100%;height:100%}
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
  background:linear-gradient(135deg,var(--accent),var(--purple));
  display:flex;align-items:center;justify-content:center;
  font-size:38px;margin:0 auto 14px;
  box-shadow:0 0 40px rgba(42,171,238,0.35);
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

/* ── CHAT LAYOUT ── */
#chatPage{flex-direction:column}
.topbar{
  display:flex;align-items:center;padding:0 16px;height:56px;
  background:rgba(10,10,20,0.85);border-bottom:1px solid var(--border);
  backdrop-filter:blur(20px);gap:12px;flex-shrink:0;z-index:10;
}
.topbar-logo{display:flex;align-items:center;gap:10px;flex:1;min-width:0}
.topbar-logo-icon{
  width:36px;height:36px;border-radius:50%;flex-shrink:0;
  background:linear-gradient(135deg,var(--accent),var(--purple));
  display:flex;align-items:center;justify-content:center;font-size:18px;
}
.topbar-name{font-weight:700;font-size:17px;white-space:nowrap}
.topbar-sub{font-size:12px;color:var(--accent);font-weight:500;white-space:nowrap}
.topbar-actions{display:flex;gap:8px;align-items:center;flex-shrink:0}
.icon-btn{
  width:36px;height:36px;border-radius:50%;border:none;
  background:var(--glass);cursor:pointer;color:var(--text2);
  display:flex;align-items:center;justify-content:center;font-size:18px;transition:.2s;
}
.icon-btn:hover{background:var(--glass2);color:var(--text)}
.menu-toggle{display:none}
.chat-body{display:flex;flex:1;overflow:hidden}

/* ── SIDEBAR ── */
.sidebar{
  width:260px;flex-shrink:0;
  background:rgba(10,10,20,0.65);
  border-right:1px solid var(--border);
  backdrop-filter:blur(20px);
  display:flex;flex-direction:column;
}
.sidebar-header{padding:14px 16px;border-bottom:1px solid var(--border)}
.sidebar-title{font-size:12px;font-weight:600;color:var(--text2);text-transform:uppercase;letter-spacing:.8px}
.online-count{display:flex;align-items:center;gap:5px;font-size:12px;color:var(--green);margin-top:4px}
.dot-green{width:7px;height:7px;border-radius:50%;background:var(--green);animation:pulse 2s infinite;flex-shrink:0}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
.user-list{flex:1;overflow-y:auto;padding:6px}
.user-item{
  display:flex;align-items:center;gap:10px;padding:9px 10px;
  border-radius:10px;cursor:pointer;transition:.15s;
}
.user-item:hover{background:var(--glass)}
.av{
  width:36px;height:36px;border-radius:50%;flex-shrink:0;
  display:flex;align-items:center;justify-content:center;
  font-size:15px;font-weight:700;color:#fff;position:relative;
}
.av.sm{width:30px;height:30px;font-size:13px}
.av-dot{
  position:absolute;bottom:0;right:0;width:10px;height:10px;
  border-radius:50%;background:var(--green);border:2px solid var(--bg);
}
.user-info{flex:1;min-width:0}
.uname-row{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.uname{font-size:13px;font-weight:500;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.me-tag{font-size:10px;color:var(--accent);font-weight:700}
.u-links{font-size:11px;color:var(--gold);margin-top:1px}
.me-card{padding:12px 16px;border-top:1px solid var(--border);display:flex;align-items:center;gap:10px;flex-shrink:0}
.me-info{flex:1;min-width:0}
.me-name{font-size:13px;font-weight:600;display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.me-links{font-size:11px;color:var(--gold);margin-top:2px}

/* ── BADGE ── */
.badge{font-size:11px;padding:2px 7px;border-radius:5px;font-weight:600;white-space:nowrap}
.badge-developer{background:rgba(42,171,238,0.15);color:var(--accent)}
.badge-tester{background:rgba(168,85,247,0.15);color:var(--purple)}
.badge-support{background:rgba(249,115,22,0.15);color:var(--orange)}

/* ── CHAT MAIN ── */
.chat-main{flex:1;display:flex;flex-direction:column;overflow:hidden;position:relative}
.msgs-wrap{flex:1;overflow-y:auto;padding:10px 14px;scroll-behavior:smooth}
.msgs-inner{display:flex;flex-direction:column;gap:3px;min-height:100%;justify-content:flex-end}

/* ── MESSAGES ── */
.msg{display:flex;gap:10px;padding:3px 0;animation:msgIn .2s ease}
@keyframes msgIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
.msg-av{
  width:36px;height:36px;border-radius:50%;flex-shrink:0;
  display:flex;align-items:center;justify-content:center;
  font-size:14px;font-weight:700;color:#fff;align-self:flex-end;cursor:pointer;
}
.msg-body{max-width:72%}
.msg-head{display:flex;align-items:center;gap:5px;margin-bottom:3px;flex-wrap:wrap}
.msg-uname{font-size:13px;font-weight:600;color:var(--accent);cursor:pointer}
.msg-uname:hover{text-decoration:underline}
.msg-time{font-size:11px;color:var(--text3)}
.msg-links-tag{font-size:11px;color:var(--gold)}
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
.sys-msg{text-align:center;padding:5px 0}
.sys-msg span{
  font-size:12px;color:var(--text3);
  background:rgba(255,255,255,0.04);
  padding:4px 14px;border-radius:20px;
  border:1px solid var(--border);
}
.welcome-msg{display:flex;flex-direction:column;align-items:center;justify-content:center;flex:1;color:var(--text3);padding:40px 20px;text-align:center}
.welcome-icon{font-size:52px;margin-bottom:14px}
.welcome-msg h3{font-size:18px;color:var(--text2);font-weight:600;margin-bottom:6px}
.welcome-msg p{font-size:14px}

/* ── TYPING ── */
.typing-bar{min-height:22px;padding:0 14px 4px;font-size:12px;color:var(--text3);display:flex;align-items:center;gap:6px}
.tdots{display:flex;gap:3px}
.tdots span{width:5px;height:5px;border-radius:50%;background:var(--text3);animation:td 1.2s infinite}
.tdots span:nth-child(2){animation-delay:.2s}
.tdots span:nth-child(3){animation-delay:.4s}
@keyframes td{0%,60%,100%{transform:translateY(0)}30%{transform:translateY(-5px)}}

/* ── INPUT ── */
.input-bar{
  padding:10px 14px 12px;border-top:1px solid var(--border);
  background:rgba(10,10,20,0.75);backdrop-filter:blur(20px);
  display:flex;align-items:flex-end;gap:10px;
}
.input-wrap{
  flex:1;background:var(--glass2);border:1px solid var(--border2);
  border-radius:22px;padding:10px 14px;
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
  width:44px;height:44px;border-radius:50%;border:none;flex-shrink:0;
  background:linear-gradient(135deg,var(--accent),var(--accent2));
  color:#fff;cursor:pointer;font-size:20px;
  display:flex;align-items:center;justify-content:center;
  transition:.2s;box-shadow:0 4px 14px rgba(42,171,238,0.3);
}
.send-btn:hover{transform:scale(1.06)}
.send-btn:active{transform:scale(.93)}

/* ── SCROLL BTN ── */
.scroll-btn{
  position:absolute;bottom:80px;right:14px;
  width:38px;height:38px;border-radius:50%;
  background:var(--glass2);border:1px solid var(--border2);
  color:var(--text);cursor:pointer;font-size:18px;
  display:none;align-items:center;justify-content:center;
  box-shadow:var(--shadow2);backdrop-filter:blur(10px);z-index:5;transition:.2s;
}
.scroll-btn.show{display:flex}
.scroll-btn:hover{background:var(--glass3)}

/* ── TOAST ── */
.toast{
  position:fixed;top:66px;left:50%;transform:translateX(-50%);
  background:rgba(30,30,50,0.95);border:1px solid var(--border2);color:var(--text);
  padding:10px 20px;border-radius:20px;font-size:13px;font-weight:500;
  z-index:500;display:none;backdrop-filter:blur(20px);box-shadow:var(--shadow);
  white-space:nowrap;
}

/* ── MODAL ── */
.overlay{
  position:fixed;inset:0;background:rgba(0,0,0,0.72);
  backdrop-filter:blur(10px);z-index:100;
  display:none;align-items:center;justify-content:center;padding:16px;
}
.overlay.show{display:flex}
.modal{
  background:rgba(12,12,22,0.97);border:1px solid var(--border2);
  border-radius:20px;width:100%;max-width:440px;
  backdrop-filter:blur(40px);box-shadow:var(--shadow);
  animation:fadeUp .22s ease;max-height:90vh;
  display:flex;flex-direction:column;overflow:hidden;
}
.modal.wide{max-width:540px}
.modal-hd{
  display:flex;align-items:center;padding:18px 20px 0;gap:12px;flex-shrink:0;
}
.modal-title{font-size:17px;font-weight:700;flex:1}
.modal-x{
  width:30px;height:30px;border-radius:50%;border:none;
  background:var(--glass2);color:var(--text2);cursor:pointer;
  display:flex;align-items:center;justify-content:center;font-size:17px;transition:.2s;
}
.modal-x:hover{background:var(--glass3);color:var(--text)}
.modal-bd{padding:18px 20px;overflow-y:auto;flex:1}

/* ── PROFILE ── */
.prof-top{display:flex;align-items:center;gap:16px;margin-bottom:18px}
.prof-av{
  width:72px;height:72px;border-radius:50%;flex-shrink:0;
  display:flex;align-items:center;justify-content:center;
  font-size:30px;font-weight:700;color:#fff;
  box-shadow:0 0 0 3px rgba(255,255,255,0.1);
}
.prof-info h2{font-size:20px;font-weight:700;margin-bottom:5px;display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.prof-status-on{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--green)}
.prof-status-off{font-size:12px;color:var(--text3)}
.stat-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}
.stat-box{background:var(--glass);border:1px solid var(--border);border-radius:12px;padding:14px;text-align:center}
.stat-val{font-size:20px;font-weight:700;color:var(--accent)}
.stat-lbl{font-size:12px;color:var(--text2);margin-top:3px}

/* ── SETTINGS ── */
.me-preview{
  display:flex;align-items:center;gap:12px;padding:14px;
  background:var(--glass);border:1px solid var(--border);
  border-radius:14px;margin-bottom:18px;
}
.settings-section{margin-bottom:18px}
.settings-section h4{font-size:11px;font-weight:600;color:var(--text3);text-transform:uppercase;letter-spacing:.8px;margin-bottom:10px}
.sett-item{
  display:flex;align-items:center;gap:12px;padding:12px;
  border-radius:12px;cursor:pointer;transition:.15s;
  background:var(--glass);border:1px solid var(--border);margin-bottom:8px;
}
.sett-item:hover{background:var(--glass2)}
.sett-icon{font-size:19px;width:30px;text-align:center}
.sett-text{flex:1}
.sett-text span{display:block;font-size:14px;font-weight:500}
.sett-text small{font-size:12px;color:var(--text2)}
.sett-val{font-size:13px;color:var(--text2)}
.logout-btn{
  width:100%;padding:12px;border:1px solid rgba(255,71,87,0.3);
  background:rgba(255,71,87,0.08);border-radius:12px;
  color:var(--red);font-size:14px;font-weight:500;cursor:pointer;transition:.2s;
}
.logout-btn:hover{background:rgba(255,71,87,0.15)}

/* ── ADMIN ── */
.admin-search{
  width:100%;padding:10px 14px;margin-bottom:12px;
  background:var(--glass);border:1px solid var(--border2);
  border-radius:12px;color:var(--text);font-size:14px;outline:none;
}
.admin-search:focus{border-color:var(--accent)}
.admin-search::placeholder{color:var(--text3)}
.admin-notice{padding:10px 14px;border-radius:10px;font-size:13px;margin-bottom:12px;display:none}
.admin-notice.ok{background:rgba(46,213,115,0.1);color:var(--green);border:1px solid rgba(46,213,115,0.2)}
.admin-notice.err{background:rgba(255,71,87,0.1);color:var(--red);border:1px solid rgba(255,71,87,0.2)}
.admin-card{background:var(--glass);border:1px solid var(--border);border-radius:12px;padding:14px;margin-bottom:10px}
.admin-card-top{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.admin-uname{font-weight:600;font-size:13px;display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.admin-meta{font-size:12px;color:var(--text3)}
.tag-banned{font-size:10px;background:rgba(255,71,87,0.15);color:var(--red);padding:2px 6px;border-radius:4px}
.tag-online{font-size:10px;background:rgba(46,213,115,0.15);color:var(--green);padding:2px 6px;border-radius:4px}
.admin-acts{display:flex;flex-wrap:wrap;gap:6px}
.abtn{padding:6px 11px;border-radius:8px;border:none;font-size:12px;font-weight:600;cursor:pointer;transition:.15s}
.abtn-badge{background:rgba(42,171,238,0.15);color:var(--accent)}
.abtn-badge:hover{background:rgba(42,171,238,0.25)}
.abtn-links{background:rgba(255,215,0,0.15);color:var(--gold)}
.abtn-links:hover{background:rgba(255,215,0,0.25)}
.abtn-ban{background:rgba(255,71,87,0.15);color:var(--red)}
.abtn-ban:hover{background:rgba(255,71,87,0.25)}
.abtn-unban{background:rgba(46,213,115,0.15);color:var(--green)}
.abtn-unban:hover{background:rgba(46,213,115,0.25)}
.abtn-clear{
  width:100%;padding:11px;border-radius:10px;border:1px solid rgba(255,71,87,0.25);
  background:rgba(255,71,87,0.08);color:var(--red);font-size:13px;
  font-weight:500;cursor:pointer;transition:.2s;margin-top:8px;
}
.abtn-clear:hover{background:rgba(255,71,87,0.18)}
.admin-empty{text-align:center;padding:30px;color:var(--text3);font-size:14px}

/* ── SUB-MODAL ── */
.sub-overlay{
  position:fixed;inset:0;background:rgba(0,0,0,0.8);backdrop-filter:blur(10px);
  z-index:200;display:none;align-items:center;justify-content:center;padding:16px;
}
.sub-overlay.show{display:flex}
.sub-box{
  background:rgba(12,12,22,0.98);border:1px solid var(--border2);
  border-radius:16px;padding:20px;width:100%;max-width:320px;
  box-shadow:var(--shadow);animation:fadeUp .2s ease;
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
.sub-acts{display:flex;gap:8px;margin-top:14px}
.sbtn{flex:1;padding:10px;border-radius:10px;border:none;font-size:14px;font-weight:600;cursor:pointer;transition:.2s}
.sbtn-ok{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff}
.sbtn-cancel{background:var(--glass2);color:var(--text2)}
.sbtn-cancel:hover{background:var(--glass3)}

/* ── ADMIN TOP BTN ── */
.admin-top-btn{
  padding:5px 10px;border-radius:7px;border:none;font-size:11px;font-weight:700;
  background:rgba(255,215,0,0.15);color:var(--gold);cursor:pointer;transition:.2s;
  display:none;align-items:center;gap:4px;white-space:nowrap;
}
.admin-top-btn:hover{background:rgba(255,215,0,0.25)}
.admin-top-btn.show{display:flex}

/* ── SIDEBAR OVERLAY (mobile) ── */
.sidebar-overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,0.55);z-index:19;backdrop-filter:blur(4px)}

/* ── AVATAR COLORS ── */
.c0{background:linear-gradient(135deg,#3b82f6,#1d4ed8)}
.c1{background:linear-gradient(135deg,#8b5cf6,#6d28d9)}
.c2{background:linear-gradient(135deg,#ec4899,#be185d)}
.c3{background:linear-gradient(135deg,#f97316,#c2410c)}
.c4{background:linear-gradient(135deg,#10b981,#047857)}
.c5{background:linear-gradient(135deg,#06b6d4,#0e7490)}
.c6{background:linear-gradient(135deg,#f59e0b,#b45309)}
.c7{background:linear-gradient(135deg,#ef4444,#b91c1c)}

/* ── RESPONSIVE ── */
@media(max-width:640px){
  .sidebar{
    position:fixed;left:-270px;top:0;bottom:0;z-index:20;
    transition:left .28s ease;width:260px;
    background:rgba(10,10,20,0.98);backdrop-filter:blur(40px);
  }
  .sidebar.open{left:0}
  .sidebar-overlay.open{display:block}
  .menu-toggle{display:flex}
  .msg-body,.msg-body.own{max-width:88%}
  .auth-card{padding:28px 20px}
}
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
  </div>
</div>

<!-- ═══ CHAT PAGE ═══ -->
<div id="chatPage" class="page">
  <div class="topbar">
    <button class="icon-btn menu-toggle" onclick="toggleSidebar()">👥</button>
    <div class="topbar-logo">
      <div class="topbar-logo-icon">✈️</div>
      <div>
        <div class="topbar-name">RetroGram</div>
        <div class="topbar-sub" id="topSub">Общий чат</div>
      </div>
    </div>
    <div class="topbar-actions">
      <button class="admin-top-btn" id="adminBtn" onclick="openAdmin()">👑 Панель</button>
      <button class="icon-btn" onclick="openSettings()">⚙️</button>
    </div>
  </div>

  <div class="chat-body">
    <div class="sidebar-overlay" id="sidebarOv" onclick="closeSidebar()"></div>
    <div class="sidebar" id="sidebar">
      <div class="sidebar-header">
        <div class="sidebar-title">В сети</div>
        <div class="online-count"><span class="dot-green"></span><span id="onlineCount">0</span> пользователей</div>
      </div>
      <div class="user-list" id="userList"></div>
      <div class="me-card" id="meCard"></div>
    </div>

    <div class="chat-main">
      <div class="msgs-wrap" id="msgsWrap">
        <div class="msgs-inner" id="msgs">
          <div class="welcome-msg">
            <div class="welcome-icon">✈️</div>
            <h3>Добро пожаловать!</h3>
            <p>Загрузка истории чата...</p>
          </div>
        </div>
      </div>
      <button class="scroll-btn" id="scrollBtn" onclick="scrollBot()">↓</button>
      <div class="typing-bar" id="typingBar"></div>
      <div class="input-bar">
        <div class="input-wrap">
          <textarea id="msgInput" placeholder="Сообщение..." rows="1" maxlength="500"></textarea>
          <span class="char-count" id="charCount">500</span>
        </div>
        <button class="send-btn" onclick="sendMsg()">➤</button>
      </div>
    </div>
  </div>
</div>

<!-- TOAST -->
<div class="toast" id="toast"></div>

<!-- ═══ PROFILE MODAL ═══ -->
<div class="overlay" id="profileOverlay">
  <div class="modal">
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
    <div class="modal-hd">
      <div class="modal-title">Настройки</div>
      <button class="modal-x" onclick="closeOverlay('settingsOverlay')">✕</button>
    </div>
    <div class="modal-bd" id="settingsBd"></div>
  </div>
</div>

<!-- ═══ ADMIN MODAL ═══ -->
<div class="overlay" id="adminOverlay">
  <div class="modal wide">
    <div class="modal-hd">
      <div class="modal-title">👑 Панель администратора</div>
      <button class="modal-x" onclick="closeOverlay('adminOverlay')">✕</button>
    </div>
    <div class="modal-bd">
      <div class="admin-notice" id="adminNotice"></div>
      <input class="admin-search" id="adminSearch" placeholder="🔍 Поиск по имени..." oninput="filterAdminUsers()"/>
      <div id="adminList"></div>
      <button class="abtn-clear" onclick="adminClearChat()">🗑️ Очистить весь чат</button>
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

<script src="/socket.io/socket.io.js"></script>
<script>
// ── STATE ──
const socket = io();
let me = null, isAdmin = false, currentTab = 'login';
let badgeTarget = null, linksTarget = null;
let allAdminUsers = [];
let atBottom = true;

// ── UTILS ──
const COLORS = ['c0','c1','c2','c3','c4','c5','c6','c7'];
function avColor(n){let h=0;for(let i=0;i<n.length;i++)h=(h*31+n.charCodeAt(i))&0xffff;return COLORS[h%8]}
function avLetter(n){return n.charAt(0).toUpperCase()}
function fmtTime(ts){return new Date(ts).toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})}
function fmtDate(ts){return ts?new Date(ts).toLocaleDateString('ru',{day:'numeric',month:'long',year:'numeric'}):'—'}
function badgeHtml(b){
  if(!b)return'';
  const m={
    developer:{icon:'👨‍💻',cls:'badge-developer',lbl:'Dev'},
    tester:{icon:'🧪',cls:'badge-tester',lbl:'QA'},
    support:{icon:'🛡️',cls:'badge-support',lbl:'Support'},
  };
  const d=m[b];return d?\`<span class="badge \${d.cls}">\${d.icon} \${d.lbl}</span>\`:'';
}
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

// ── AUTH ──
function switchTab(tab){
  currentTab=tab;
  document.querySelectorAll('.auth-tab').forEach((b,i)=>{
    b.classList.toggle('active',(tab==='login'&&i===0)||(tab==='register'&&i===1));
  });
  document.getElementById('authSubmitBtn').textContent=tab==='login'?'Войти':'Зарегистрироваться';
  document.getElementById('authError').style.display='none';
}
function doAuth(e){
  if(e)e.preventDefault();
  const u=document.getElementById('authUser').value.trim();
  const p=document.getElementById('authPass').value;
  if(!u||!p){showAuthErr('Заполните все поля');return}
  document.getElementById('authSubmitBtn').disabled=true;
  document.getElementById('authSubmitBtn').textContent='Загрузка...';
  socket.emit(currentTab,{username:u,password:p});
}
function showAuthErr(msg){
  const e=document.getElementById('authError');e.textContent=msg;e.style.display='block';
  const btn=document.getElementById('authSubmitBtn');
  btn.disabled=false;btn.textContent=currentTab==='login'?'Войти':'Зарегистрироваться';
}

socket.on('authError',({message})=>showAuthErr(message));
socket.on('authSuccess',data=>{
  me=data;isAdmin=data.isAdmin;
  if(isAdmin)document.getElementById('adminBtn').classList.add('show');
  renderMeCard();
  showPage('chatPage');
});
socket.on('kicked',()=>{
  showPage('authPage');
  showAuthErr('Выполнен вход с другого устройства');
});
socket.on('banned',({reason})=>{
  showToast('🚫 Вы заблокированы: '+(reason||'без причины'),6000);
  setTimeout(()=>location.reload(),4000);
});

// ── MESSAGES ──
function renderMsg(msg){
  const wrap=document.getElementById('msgs');
  if(msg.type==='system'){
    const d=document.createElement('div');d.className='sys-msg';
    d.innerHTML=\`<span>\${msg.text}</span>\`;
    wrap.appendChild(d);return;
  }
  const own=me&&msg.username===me.username;
  // avatar
  const av=document.createElement('div');
  av.className=\`msg-av \${avColor(msg.username)}\`;
  av.textContent=avLetter(msg.username);
  av.onclick=()=>openProfile(msg.username);
  // header
  const head=document.createElement('div');head.className='msg-head';
  const nm=document.createElement('span');nm.className='msg-uname';
  nm.textContent=msg.username;nm.onclick=()=>openProfile(msg.username);
  const tm=document.createElement('span');tm.className='msg-time';tm.textContent=fmtTime(msg.timestamp);
  if(own){head.appendChild(tm);if(msg.badge)head.insertAdjacentHTML('afterbegin',badgeHtml(msg.badge));head.appendChild(nm)}
  else{head.appendChild(nm);if(msg.badge)head.insertAdjacentHTML('beforeend',badgeHtml(msg.badge));head.appendChild(tm);}
  if(msg.links>0){const l=document.createElement('span');l.className='msg-links-tag';l.textContent='💰'+msg.links;head.appendChild(l)}
  // bubble
  const bbl=document.createElement('div');bbl.className='bubble';bbl.textContent=msg.text;
  const body=document.createElement('div');body.className='msg-body';
  body.appendChild(head);body.appendChild(bbl);
  const row=document.createElement('div');row.className='msg'+(own?' own':'');
  if(!own)row.appendChild(av);row.appendChild(body);if(own)row.appendChild(av);
  wrap.appendChild(row);
}

function clearWelcome(){const w=document.querySelector('.welcome-msg');if(w)w.remove()}

socket.on('messageHistory',msgs=>{
  const wrap=document.getElementById('msgs');
  wrap.innerHTML='';
  if(!msgs.length){
    wrap.innerHTML='<div class="welcome-msg"><div class="welcome-icon">✈️</div><h3>Начните общение!</h3><p>Напишите первое сообщение</p></div>';
    return;
  }
  msgs.forEach(m=>renderMsg(m));
  scrollBot();
});
socket.on('message',msg=>{
  clearWelcome();renderMsg(msg);
  if(atBottom)scrollBot();
  else document.getElementById('scrollBtn').classList.add('show');
});
socket.on('systemMessage',msg=>{clearWelcome();renderMsg(msg);if(atBottom)scrollBot()});
socket.on('chatCleared',()=>{
  document.getElementById('msgs').innerHTML=
    '<div class="welcome-msg"><div class="welcome-icon">🗑️</div><h3>Чат очищен</h3><p>Начните заново</p></div>';
});

// ── SCROLL ──
const msgsWrap=document.getElementById('msgsWrap');
msgsWrap.addEventListener('scroll',()=>{
  const d=msgsWrap.scrollHeight-msgsWrap.scrollTop-msgsWrap.clientHeight;
  atBottom=d<80;
  document.getElementById('scrollBtn').classList.toggle('show',!atBottom&&d>100);
});
function scrollBot(){msgsWrap.scrollTop=msgsWrap.scrollHeight;atBottom=true;document.getElementById('scrollBtn').classList.remove('show')}

// ── USERS ──
socket.on('userList',users=>{
  document.getElementById('onlineCount').textContent=users.length;
  document.getElementById('topSub').textContent=users.length===1?'1 в сети':users.length+' в сети';
  const ul=document.getElementById('userList');ul.innerHTML='';
  users.forEach(u=>{
    const isMe=me&&u.username===me.username;
    const d=document.createElement('div');d.className='user-item';
    d.onclick=()=>{openProfile(u.username);closeSidebar()};
    d.innerHTML=\`
      <div class="av \${avColor(u.username)}">\${avLetter(u.username)}<span class="av-dot"></span></div>
      <div class="user-info">
        <div class="uname-row">
          <span class="uname">\${u.username}</span>
          \${isMe?'<span class="me-tag">Вы</span>':''}
          \${u.badge?badgeHtml(u.badge):''}
        </div>
        \${u.links>0?'<div class="u-links">💰 '+u.links+' Links</div>':''}
      </div>\`;
    ul.appendChild(d);
  });
  if(me){const u2=users.find(u=>u.username===me.username);if(u2){me.links=u2.links;me.badge=u2.badge;renderMeCard()}}
});
function renderMeCard(){
  if(!me)return;
  document.getElementById('meCard').innerHTML=\`
    <div class="av sm \${avColor(me.username)}">\${avLetter(me.username)}</div>
    <div class="me-info">
      <div class="me-name">\${me.username}\${me.badge?badgeHtml(me.badge):''}</div>
      \${me.links>0?'<div class="me-links">💰 '+me.links+' Links</div>':''}
    </div>\`;
}

// ── TYPING ──
let typTimeout=null;
const inp=document.getElementById('msgInput');
inp.addEventListener('input',()=>{
  ar(inp);
  const l=inp.value.length;
  const cc=document.getElementById('charCount');cc.textContent=500-l;cc.className='char-count'+(l>450?' warn':'');
  socket.emit('typing',true);clearTimeout(typTimeout);typTimeout=setTimeout(()=>socket.emit('typing',false),2000);
});
inp.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();sendMsg()}});
socket.on('typingUpdate',list=>{
  const bar=document.getElementById('typingBar');
  const others=list.filter(u=>u!==me?.username);
  if(!others.length){bar.innerHTML='';return}
  const names=others.slice(0,3).join(', ')+(others.length>3?' и др.':'');
  bar.innerHTML=\`<div class="tdots"><span></span><span></span><span></span></div><span>\${names} \${others.length===1?'печатает':'печатают'}...</span>\`;
});

// ── SEND ──
function sendMsg(){
  const t=inp.value.trim();if(!t)return;
  socket.emit('sendMessage',{text:t});
  inp.value='';inp.style.height='auto';
  document.getElementById('charCount').textContent='500';
  socket.emit('typing',false);clearTimeout(typTimeout);
}
socket.on('rateLimit',()=>showToast('⚠️ Подождите, слишком много сообщений!'));

// ── SIDEBAR ──
function toggleSidebar(){
  document.getElementById('sidebar').classList.toggle('open');
  document.getElementById('sidebarOv').classList.toggle('open');
}
function closeSidebar(){
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebarOv').classList.remove('open');
}

// ── OVERLAYS ──
function openOverlay(id){document.getElementById(id).classList.add('show')}
function closeOverlay(id){document.getElementById(id).classList.remove('show')}
document.querySelectorAll('.overlay').forEach(o=>o.addEventListener('click',e=>{if(e.target===o)closeOverlay(o.id)}));

// ── PROFILE ──
function openProfile(username){
  document.getElementById('profileBd').innerHTML='<div style="text-align:center;padding:30px;color:var(--text3)">Загрузка...</div>';
  openOverlay('profileOverlay');
  socket.emit('getProfile',{username});
}
socket.on('profileData',data=>{
  if(!data){document.getElementById('profileBd').innerHTML='<p style="color:var(--text3)">Пользователь не найден</p>';return}
  document.getElementById('profileBd').innerHTML=\`
    <div class="prof-top">
      <div class="prof-av \${avColor(data.username)}">\${avLetter(data.username)}</div>
      <div class="prof-info">
        <h2>\${data.username}\${data.badge?badgeHtml(data.badge):''}</h2>
        \${data.online
          ?'<div class="prof-status-on"><span class="dot-green"></span>В сети</div>'
          :'<div class="prof-status-off">Не в сети</div>'}
        \${data.banned?'<div style="color:var(--red);font-size:12px;margin-top:4px">🚫 Заблокирован</div>':''}
      </div>
    </div>
    <div class="stat-grid">
      <div class="stat-box"><div class="stat-val">\${data.links||0}</div><div class="stat-lbl">💰 Links</div></div>
      <div class="stat-box"><div class="stat-val" style="font-size:13px">\${fmtDate(data.registered)}</div><div class="stat-lbl">📅 Регистрация</div></div>
    </div>\`;
});

// ── SETTINGS ──
function openSettings(){
  if(!me)return;
  document.getElementById('settingsBd').innerHTML=\`
    <div class="me-preview">
      <div class="av \${avColor(me.username)}">\${avLetter(me.username)}</div>
      <div class="me-info">
        <div class="me-name" style="font-size:15px">\${me.username}\${me.badge?badgeHtml(me.badge):''}</div>
        <div style="font-size:13px;color:var(--text2);margin-top:3px">\${me.links>0?'💰 '+me.links+' Links':'0 Links'}</div>
      </div>
    </div>
    <div class="settings-section">
      <h4>Аккаунт</h4>
      <div class="sett-item" onclick="openProfile(me.username);closeOverlay('settingsOverlay')">
        <div class="sett-icon">👤</div>
        <div class="sett-text"><span>Мой профиль</span><small>Посмотреть свой профиль</small></div>
        <div class="sett-val">›</div>
      </div>
      <div class="sett-item">
        <div class="sett-icon">💰</div>
        <div class="sett-text"><span>Links</span><small>Валюта RetroGram</small></div>
        <div class="sett-val" style="color:var(--gold)">\${me.links||0}</div>
      </div>
      <div class="sett-item">
        <div class="sett-icon">🏅</div>
        <div class="sett-text"><span>Значок</span><small>Ваш статус</small></div>
        <div class="sett-val">\${me.badge||'Нет'}</div>
      </div>
    </div>
    <div class="settings-section">
      <h4>О приложении</h4>
      <div class="sett-item">
        <div class="sett-icon">✈️</div>
        <div class="sett-text"><span>RetroGram</span><small>Версия 1.0.0</small></div>
      </div>
      <div class="sett-item">
        <div class="sett-icon">🔒</div>
        <div class="sett-text"><span>Безопасность</span><small>Rate limit: 5 сообщений / 3 сек</small></div>
      </div>
    </div>
    <button class="logout-btn" onclick="logout()">🚪 Выйти из аккаунта</button>\`;
  openOverlay('settingsOverlay');
}
function logout(){socket.disconnect();location.reload()}

// ── ADMIN ──
function openAdmin(){
  if(!isAdmin)return;
  socket.emit('admin_getUsers');
  openOverlay('adminOverlay');
}
socket.on('adminUserList',list=>{allAdminUsers=list;renderAdminList(list)});
function filterAdminUsers(){
  const q=document.getElementById('adminSearch').value.toLowerCase();
  renderAdminList(allAdminUsers.filter(u=>u.username.toLowerCase().includes(q)));
}
function renderAdminList(list){
  const ul=document.getElementById('adminList');ul.innerHTML='';
  if(!list.length){ul.innerHTML='<div class="admin-empty">Пользователи не найдены</div>';return}
  list.forEach(u=>{
    const d=document.createElement('div');d.className='admin-card';
    const banBtn=u.banned
      ?\`<button class="abtn abtn-unban" onclick="adminAction('admin_unban','\${u.username}')">✅ Разбанить</button>\`
      :\`<button class="abtn abtn-ban" onclick="promptBan('\${u.username}')">🚫 Забанить</button>\`;
    d.innerHTML=\`
      <div class="admin-card-top">
        <div class="av sm \${avColor(u.username)}">\${avLetter(u.username)}</div>
        <div style="flex:1">
          <div class="admin-uname">\${u.username}\${u.badge?badgeHtml(u.badge):''}
            \${u.online?'<span class="tag-online">В сети</span>':''}
            \${u.banned?'<span class="tag-banned">Забанен</span>':''}
          </div>
          <div class="admin-meta">Links: \${u.links||0}\${u.banned?' · '+u.banReason:''}</div>
        </div>
      </div>
      <div class="admin-acts">
        <button class="abtn abtn-badge" onclick="openBadgePicker('\${u.username}')">🏅 Значок</button>
        <button class="abtn abtn-links" onclick="openLinksPicker('\${u.username}')">💰 Links</button>
        \${banBtn}
      </div>\`;
    ul.appendChild(d);
  });
}
function adminAction(ev,username,extra){
  const data={username,...(extra||{})};
  socket.emit(ev,data);
}
function promptBan(username){
  const reason=prompt('Причина бана для '+username+':');
  if(reason===null)return;
  socket.emit('admin_ban',{username,reason:reason||'нарушение правил'});
}
socket.on('adminMsg',({ok,text})=>{
  const el=document.getElementById('adminNotice');
  el.className='admin-notice '+(ok?'ok':'err');
  el.textContent=(ok?'✅ ':'❌ ')+text;
  el.style.display='block';
  clearTimeout(el._to);el._to=setTimeout(()=>el.style.display='none',3500);
  socket.emit('admin_getUsers');
});
function adminClearChat(){
  if(confirm('Очистить весь чат? Это нельзя отменить.'))socket.emit('admin_clearChat');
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

function openSub(id){document.getElementById(id).classList.add('show')}
function closeSub(id){document.getElementById(id).classList.remove('show')}
document.querySelectorAll('.sub-overlay').forEach(s=>s.addEventListener('click',e=>{if(e.target===s)s.classList.remove('show')}));
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'){
    document.querySelectorAll('.overlay.show,.sub-overlay.show').forEach(m=>m.classList.remove('show'));
  }
});

// ── INIT ──
showPage('authPage');
</script>
</body>
</html>`;

app.get('/', (req, res) => res.send(HTML));
app.get('/favicon.ico', (req, res) => res.status(204).end());

server.listen(PORT, '0.0.0.0', () => {
  console.log(`✈️  RetroGram запущен на порту ${PORT}`);
  console.log(`👑 Администратор: ${ADMIN_USERNAME}`);
  console.log(`   Смена имени: ADMIN_USERNAME=ИмяАдмина node server.js`);
});
