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

const users = {};
const onlineUsers = {};
const messages = [];
const rateLimitMap = {};
const typingUsers = new Set();

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .replace(/\//g, '&#x2F;');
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

function loginUser(socket, username) {
  if (users[username]?.banned) {
    return socket.emit('authError', { message: `Вы заблокированы: ${users[username].banReason || 'без причины'}` });
  }
  const existing = [...io.sockets.sockets.values()].find(s => onlineUsers[s.id] === username);
  if (existing && existing.id !== socket.id) {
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
    if (!/^[a-zA-Z0-9_а-яёА-ЯЁ]+$/u.test(u)) return socket.emit('authError', { message: 'Только буквы, цифры и _' });
    if (users[u]) return socket.emit('authError', { message: 'Пользователь уже существует' });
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
    const msg = { id: crypto.randomUUID(), type: 'message', username, text: safe, timestamp: Date.now(), badge: users[username]?.badge || null, links: users[username]?.links || 0 };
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
    socket.emit('profileData', { username, badge: users[username].badge, links: users[username].links, registered: users[username].registered, online: Object.values(onlineUsers).includes(username), banned: users[username].banned });
  });

  socket.on('admin_getUsers', () => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    socket.emit('adminUserList', Object.entries(users).map(([u, d]) => ({ username: u, badge: d.badge, links: d.links, banned: d.banned, banReason: d.banReason, online: Object.values(onlineUsers).includes(u) })));
  });

  socket.on('admin_ban', ({ username, reason }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    if (!users[username]) return socket.emit('adminMsg', { ok: false, text: 'Пользователь не найден' });
    users[username].banned = true;
    users[username].banReason = escapeHtml(String(reason || 'нарушение правил'));
    const s = [...io.sockets.sockets.values()].find(s => onlineUsers[s.id] === username);
    if (s) { s.emit('banned', { reason: users[username].banReason }); delete onlineUsers[s.id]; }
    broadcastUsers();
    socket.emit('adminMsg', { ok: true, text: `${username} заблокирован` });
    socket.emit('admin_getUsers');
    io.to(socket.id).emit('adminUserList', Object.entries(users).map(([u, d]) => ({ username: u, badge: d.badge, links: d.links, banned: d.banned, banReason: d.banReason, online: Object.values(onlineUsers).includes(u) })));
  });

  socket.on('admin_unban', ({ username }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    if (!users[username]) return socket.emit('adminMsg', { ok: false, text: 'Пользователь не найден' });
    users[username].banned = false;
    users[username].banReason = '';
    socket.emit('adminMsg', { ok: true, text: `${username} разблокирован` });
    io.to(socket.id).emit('adminUserList', Object.entries(users).map(([u, d]) => ({ username: u, badge: d.badge, links: d.links, banned: d.banned, banReason: d.banReason, online: Object.values(onlineUsers).includes(u) })));
  });

  socket.on('admin_setBadge', ({ username, badge }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    if (!users[username]) return socket.emit('adminMsg', { ok: false, text: 'Пользователь не найден' });
    users[username].badge = badge || null;
    broadcastUsers();
    socket.emit('adminMsg', { ok: true, text: `Значок обновлён для ${username}` });
    io.to(socket.id).emit('adminUserList', Object.entries(users).map(([u, d]) => ({ username: u, badge: d.badge, links: d.links, banned: d.banned, banReason: d.banReason, online: Object.values(onlineUsers).includes(u) })));
  });

  socket.on('admin_setLinks', ({ username, amount }) => {
    if (onlineUsers[socket.id] !== ADMIN_USERNAME) return;
    if (!users[username]) return socket.emit('adminMsg', { ok: false, text: 'Пользователь не найден' });
    users[username].links = Math.max(0, parseInt(amount) || 0);
    broadcastUsers();
    socket.emit('adminMsg', { ok: true, text: `Links установлены: ${users[username].links}` });
    io.to(socket.id).emit('adminUserList', Object.entries(users).map(([u, d]) => ({ username: u, badge: d.badge, links: d.links, banned: d.banned, banReason: d.banReason, online: Object.values(onlineUsers).includes(u) })));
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

const HTML = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1.0,maximum-scale=1.0"/>
<title>RetroGram</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
:root{
  --bg:#0a0a0f;
  --bg2:#0f0f1a;
  --glass:rgba(255,255,255,0.04);
  --glass2:rgba(255,255,255,0.08);
  --glass3:rgba(255,255,255,0.12);
  --border:rgba(255,255,255,0.08);
  --border2:rgba(255,255,255,0.14);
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
  --radius:16px;
  --radius2:12px;
  --radius3:8px;
  --shadow:0 8px 32px rgba(0,0,0,0.5);
  --shadow2:0 4px 16px rgba(0,0,0,0.3);
}
html,body{height:100%;width:100%;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;background:var(--bg);color:var(--text)}

/* SCROLLBAR */
::-webkit-scrollbar{width:4px;height:4px}
::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:var(--glass3);border-radius:4px}

/* AUTH PAGE */
#authPage{
  display:flex;align-items:center;justify-content:center;min-height:100vh;
  background:radial-gradient(ellipse at 20% 50%,rgba(42,171,238,0.08) 0%,transparent 60%),
             radial-gradient(ellipse at 80% 20%,rgba(168,85,247,0.06) 0%,transparent 50%),
             var(--bg);
  padding:20px;
}
.auth-card{
  width:100%;max-width:400px;
  background:rgba(255,255,255,0.04);
  border:1px solid var(--border2);
  border-radius:24px;
  padding:40px 32px;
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
  font-size:36px;margin:0 auto 16px;
  box-shadow:0 0 40px rgba(42,171,238,0.3);
}
.auth-logo h1{font-size:26px;font-weight:700;color:var(--text);letter-spacing:-.5px}
.auth-logo p{font-size:14px;color:var(--text2);margin-top:4px}
.auth-tabs{display:flex;background:rgba(0,0,0,0.3);border-radius:12px;padding:4px;margin-bottom:24px}
.auth-tab{
  flex:1;padding:10px;text-align:center;border-radius:10px;cursor:pointer;
  font-size:14px;font-weight:500;color:var(--text2);transition:.2s;border:none;background:none;
}
.auth-tab.active{background:var(--glass2);color:var(--text);box-shadow:var(--shadow2)}
.auth-field{margin-bottom:16px}
.auth-field label{display:block;font-size:13px;font-weight:500;color:var(--text2);margin-bottom:8px}
.auth-field input{
  width:100%;padding:14px 16px;
  background:rgba(0,0,0,0.3);
  border:1px solid var(--border2);
  border-radius:12px;
  color:var(--text);font-size:15px;outline:none;
  transition:.2s;
}
.auth-field input:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent3)}
.auth-field input::placeholder{color:var(--text3)}
.auth-btn{
  width:100%;padding:14px;
  background:linear-gradient(135deg,var(--accent),var(--accent2));
  border:none;border-radius:12px;
  color:#fff;font-size:15px;font-weight:600;cursor:pointer;
  transition:.2s;margin-top:4px;
  box-shadow:0 4px 20px rgba(42,171,238,0.3);
}
.auth-btn:hover{transform:translateY(-1px);box-shadow:0 6px 24px rgba(42,171,238,0.4)}
.auth-btn:active{transform:translateY(0)}
.auth-error{
  background:rgba(255,71,87,0.1);border:1px solid rgba(255,71,87,0.3);
  border-radius:10px;padding:10px 14px;
  font-size:13px;color:var(--red);margin-top:12px;display:none;
}

/* CHAT PAGE */
#chatPage{display:none;height:100vh;display:none;flex-direction:column}
#chatPage.active{display:flex}
.chat-layout{display:flex;flex:1;overflow:hidden}

/* TOPBAR */
.topbar{
  display:flex;align-items:center;padding:0 16px;height:56px;
  background:rgba(10,10,20,0.8);
  border-bottom:1px solid var(--border);
  backdrop-filter:blur(20px);
  gap:12px;flex-shrink:0;
  position:relative;z-index:10;
}
.topbar-logo{display:flex;align-items:center;gap:10px;flex:1}
.topbar-logo-icon{
  width:36px;height:36px;border-radius:50%;
  background:linear-gradient(135deg,var(--accent),var(--purple));
  display:flex;align-items:center;justify-content:center;font-size:18px;flex-shrink:0;
}
.topbar-name{font-weight:700;font-size:17px;color:var(--text)}
.topbar-sub{font-size:12px;color:var(--accent);font-weight:500}
.topbar-actions{display:flex;gap:8px;align-items:center}
.icon-btn{
  width:36px;height:36px;border-radius:50%;border:none;
  background:var(--glass);cursor:pointer;color:var(--text2);
  display:flex;align-items:center;justify-content:center;font-size:18px;
  transition:.2s;
}
.icon-btn:hover{background:var(--glass2);color:var(--text)}
.menu-toggle{display:none}

/* SIDEBAR */
.sidebar{
  width:260px;flex-shrink:0;
  background:rgba(10,10,20,0.6);
  border-right:1px solid var(--border);
  backdrop-filter:blur(20px);
  display:flex;flex-direction:column;
  transition:.3s;
}
.sidebar-header{padding:16px;border-bottom:1px solid var(--border)}
.sidebar-header h3{font-size:13px;font-weight:600;color:var(--text2);text-transform:uppercase;letter-spacing:.8px}
.online-count{
  display:inline-flex;align-items:center;gap:5px;
  font-size:12px;color:var(--green);margin-top:4px;
}
.online-dot{width:7px;height:7px;border-radius:50%;background:var(--green);animation:pulse 2s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.5}}
.user-list{flex:1;overflow-y:auto;padding:8px}
.user-item{
  display:flex;align-items:center;gap:10px;padding:10px 12px;
  border-radius:var(--radius3);cursor:pointer;transition:.15s;
  position:relative;
}
.user-item:hover{background:var(--glass)}
.user-avatar{
  width:36px;height:36px;border-radius:50%;flex-shrink:0;
  display:flex;align-items:center;justify-content:center;
  font-size:15px;font-weight:700;color:#fff;
  position:relative;
}
.user-avatar::after{
  content:'';position:absolute;bottom:0;right:0;
  width:10px;height:10px;border-radius:50%;
  background:var(--green);border:2px solid var(--bg);
}
.user-info{flex:1;min-width:0}
.user-name-row{display:flex;align-items:center;gap:4px}
.user-name{font-size:14px;font-weight:500;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.badge{font-size:11px;padding:2px 6px;border-radius:4px;font-weight:600;flex-shrink:0}
.badge-developer{background:rgba(42,171,238,0.15);color:var(--accent)}
.badge-tester{background:rgba(168,85,247,0.15);color:var(--purple)}
.badge-support{background:rgba(249,115,22,0.15);color:var(--orange)}
.badge-admin{background:rgba(255,215,0,0.15);color:var(--gold)}
.user-links{font-size:12px;color:var(--text3);display:flex;align-items:center;gap:3px}
.me-label{font-size:11px;color:var(--accent);font-weight:600}

/* CHAT MAIN */
.chat-main{flex:1;display:flex;flex-direction:column;overflow:hidden;position:relative}
.messages-wrap{flex:1;overflow-y:auto;padding:12px 16px;scroll-behavior:smooth}
.messages-inner{display:flex;flex-direction:column;gap:4px;min-height:100%}

/* MESSAGES */
.msg{display:flex;gap:10px;padding:4px 0;animation:msgIn .2s ease}
@keyframes msgIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
.msg-avatar{
  width:38px;height:38px;border-radius:50%;flex-shrink:0;
  display:flex;align-items:center;justify-content:center;
  font-size:15px;font-weight:700;color:#fff;align-self:flex-end;cursor:pointer;
  margin-bottom:2px;
}
.msg-body{max-width:75%;min-width:60px}
.msg-header{display:flex;align-items:center;gap:6px;margin-bottom:3px;flex-wrap:wrap}
.msg-username{font-size:13px;font-weight:600;cursor:pointer}
.msg-username:hover{text-decoration:underline}
.msg-time{font-size:11px;color:var(--text3)}
.msg-bubble{
  background:var(--glass2);
  border:1px solid var(--border);
  border-radius:18px 18px 18px 4px;
  padding:10px 14px;
  font-size:14.5px;line-height:1.5;
  color:var(--text);
  word-break:break-word;
  backdrop-filter:blur(10px);
  position:relative;
}
.msg.own{flex-direction:row-reverse}
.msg.own .msg-body{align-items:flex-end;display:flex;flex-direction:column}
.msg.own .msg-bubble{
  background:linear-gradient(135deg,rgba(42,171,238,0.2),rgba(42,171,238,0.12));
  border-color:rgba(42,171,238,0.25);
  border-radius:18px 18px 4px 18px;
}
.msg.own .msg-header{flex-direction:row-reverse}
.msg-links{font-size:11px;color:var(--gold);display:flex;align-items:center;gap:2px}

.sys-msg{
  text-align:center;padding:6px 0;
}
.sys-msg span{
  font-size:12px;color:var(--text3);
  background:rgba(255,255,255,0.04);
  padding:4px 12px;border-radius:20px;
  border:1px solid var(--border);
}

/* TYPING */
.typing-bar{
  min-height:20px;padding:0 16px 4px;
  font-size:12px;color:var(--text3);
  display:flex;align-items:center;gap:6px;
}
.typing-dots{display:flex;gap:3px}
.typing-dots span{
  width:5px;height:5px;border-radius:50%;background:var(--text3);
  animation:typingDot 1.2s infinite;
}
.typing-dots span:nth-child(2){animation-delay:.2s}
.typing-dots span:nth-child(3){animation-delay:.4s}
@keyframes typingDot{0%,60%,100%{transform:translateY(0)}30%{transform:translateY(-5px)}}

/* INPUT BAR */
.input-bar{
  padding:10px 16px 12px;
  border-top:1px solid var(--border);
  background:rgba(10,10,20,0.7);
  backdrop-filter:blur(20px);
  display:flex;align-items:flex-end;gap:10px;
}
.input-wrap{
  flex:1;background:var(--glass2);border:1px solid var(--border2);
  border-radius:22px;padding:10px 16px;
  display:flex;align-items:flex-end;gap:8px;
  transition:.2s;
}
.input-wrap:focus-within{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent3)}
#msgInput{
  flex:1;background:none;border:none;outline:none;
  color:var(--text);font-size:15px;resize:none;
  max-height:120px;line-height:1.4;
  font-family:inherit;
}
#msgInput::placeholder{color:var(--text3)}
.char-count{font-size:11px;color:var(--text3);white-space:nowrap;align-self:flex-end;padding-bottom:2px}
.char-count.warn{color:var(--red)}
.send-btn{
  width:44px;height:44px;border-radius:50%;border:none;flex-shrink:0;
  background:linear-gradient(135deg,var(--accent),var(--accent2));
  color:#fff;cursor:pointer;font-size:20px;
  display:flex;align-items:center;justify-content:center;
  transition:.2s;box-shadow:0 4px 16px rgba(42,171,238,0.3);
}
.send-btn:hover{transform:scale(1.05)}
.send-btn:active{transform:scale(.95)}

/* RATE LIMIT TOAST */
.toast{
  position:fixed;top:70px;left:50%;transform:translateX(-50%);
  background:rgba(255,71,87,0.9);color:#fff;
  padding:10px 20px;border-radius:20px;font-size:13px;font-weight:500;
  z-index:1000;display:none;backdrop-filter:blur(10px);
  box-shadow:var(--shadow);
}

/* MODAL */
.modal-overlay{
  position:fixed;inset:0;background:rgba(0,0,0,0.7);
  backdrop-filter:blur(8px);z-index:100;
  display:none;align-items:center;justify-content:center;padding:16px;
}
.modal-overlay.active{display:flex}
.modal{
  background:rgba(15,15,26,0.95);border:1px solid var(--border2);
  border-radius:20px;width:100%;max-width:440px;
  backdrop-filter:blur(40px);box-shadow:var(--shadow);
  animation:fadeUp .25s ease;overflow:hidden;
  max-height:90vh;display:flex;flex-direction:column;
}
.modal-header{
  display:flex;align-items:center;padding:20px 20px 0;gap:12px;flex-shrink:0;
}
.modal-title{font-size:18px;font-weight:700;flex:1}
.modal-close{
  width:32px;height:32px;border-radius:50%;border:none;
  background:var(--glass2);color:var(--text2);cursor:pointer;
  display:flex;align-items:center;justify-content:center;font-size:18px;
  transition:.2s;
}
.modal-close:hover{background:var(--glass3);color:var(--text)}
.modal-body{padding:20px;overflow-y:auto;flex:1}

/* PROFILE MODAL */
.profile-top{display:flex;align-items:center;gap:16px;margin-bottom:20px}
.profile-avatar{
  width:72px;height:72px;border-radius:50%;
  display:flex;align-items:center;justify-content:center;
  font-size:30px;font-weight:700;color:#fff;flex-shrink:0;
  box-shadow:0 0 0 3px rgba(255,255,255,0.1);
}
.profile-info h2{font-size:20px;font-weight:700;margin-bottom:4px;display:flex;align-items:center;gap:6px}
.profile-info p{font-size:13px;color:var(--text2)}
.profile-stats{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:16px}
.stat-card{
  background:var(--glass);border:1px solid var(--border);
  border-radius:12px;padding:14px;text-align:center;
}
.stat-card .val{font-size:22px;font-weight:700;color:var(--accent)}
.stat-card .lbl{font-size:12px;color:var(--text2);margin-top:3px}
.online-badge{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--green)}
.offline-badge{font-size:12px;color:var(--text3)}

/* SETTINGS */
.settings-section{margin-bottom:20px}
.settings-section h4{font-size:12px;font-weight:600;color:var(--text3);text-transform:uppercase;letter-spacing:.8px;margin-bottom:10px}
.settings-item{
  display:flex;align-items:center;gap:12px;padding:12px;
  border-radius:12px;cursor:pointer;transition:.15s;
  background:var(--glass);border:1px solid var(--border);margin-bottom:8px;
}
.settings-item:hover{background:var(--glass2)}
.settings-item-icon{font-size:20px;width:32px;text-align:center}
.settings-item-text{flex:1}
.settings-item-text span{display:block;font-size:14px;font-weight:500;color:var(--text)}
.settings-item-text small{font-size:12px;color:var(--text2)}
.settings-val{font-size:13px;color:var(--text2)}
.settings-divider{height:1px;background:var(--border);margin:16px 0}
.settings-me{display:flex;align-items:center;gap:12px;padding:14px;background:var(--glass);border:1px solid var(--border);border-radius:14px;margin-bottom:20px}
.settings-me-av{width:48px;height:48px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:700;color:#fff}
.settings-me-info h3{font-size:16px;font-weight:600}
.settings-me-info p{font-size:13px;color:var(--text2)}
.logout-btn{
  width:100%;padding:12px;border:1px solid rgba(255,71,87,0.3);
  background:rgba(255,71,87,0.08);border-radius:12px;
  color:var(--red);font-size:14px;font-weight:500;cursor:pointer;transition:.2s;
}
.logout-btn:hover{background:rgba(255,71,87,0.15)}

/* ADMIN PANEL */
.admin-search{
  width:100%;padding:10px 14px;
  background:var(--glass);border:1px solid var(--border2);
  border-radius:12px;color:var(--text);font-size:14px;outline:none;margin-bottom:14px;
}
.admin-search:focus{border-color:var(--accent)}
.admin-search::placeholder{color:var(--text3)}
.admin-user-card{
  background:var(--glass);border:1px solid var(--border);
  border-radius:12px;padding:14px;margin-bottom:10px;
}
.admin-user-top{display:flex;align-items:center;gap:10px;margin-bottom:10px}
.admin-user-av{width:38px;height:38px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:700;color:#fff;flex-shrink:0}
.admin-user-name{font-weight:600;font-size:14px;display:flex;align-items:center;gap:6px}
.admin-user-meta{font-size:12px;color:var(--text3)}
.banned-tag{font-size:11px;background:rgba(255,71,87,0.15);color:var(--red);padding:2px 6px;border-radius:4px}
.online-tag{font-size:11px;background:rgba(46,213,115,0.15);color:var(--green);padding:2px 6px;border-radius:4px}
.admin-actions{display:flex;flex-wrap:wrap;gap:6px}
.admin-btn{
  padding:6px 12px;border-radius:8px;border:none;font-size:12px;font-weight:600;cursor:pointer;transition:.2s;
}
.admin-btn-badge{background:rgba(42,171,238,0.15);color:var(--accent)}
.admin-btn-badge:hover{background:rgba(42,171,238,0.25)}
.admin-btn-links{background:rgba(255,215,0,0.15);color:var(--gold)}
.admin-btn-links:hover{background:rgba(255,215,0,0.25)}
.admin-btn-ban{background:rgba(255,71,87,0.15);color:var(--red)}
.admin-btn-ban:hover{background:rgba(255,71,87,0.25)}
.admin-btn-unban{background:rgba(46,213,115,0.15);color:var(--green)}
.admin-btn-unban:hover{background:rgba(46,213,115,0.25)}
.admin-btn-clear{background:rgba(255,71,87,0.1);color:var(--red);width:100%;padding:10px;border-radius:10px;border:1px solid rgba(255,71,87,0.2);font-size:13px;margin-top:10px}
.admin-btn-clear:hover{background:rgba(255,71,87,0.2)}
.admin-msg{padding:10px 14px;border-radius:10px;font-size:13px;margin-bottom:12px;display:none}
.admin-msg.ok{background:rgba(46,213,115,0.1);color:var(--green);border:1px solid rgba(46,213,115,0.2)}
.admin-msg.err{background:rgba(255,71,87,0.1);color:var(--red);border:1px solid rgba(255,71,87,0.2)}

/* SUB MODAL (badge/links picker) */
.sub-modal{
  position:fixed;inset:0;background:rgba(0,0,0,0.8);backdrop-filter:blur(8px);
  z-index:200;display:none;align-items:center;justify-content:center;padding:16px;
}
.sub-modal.active{display:flex}
.sub-modal-box{
  background:rgba(15,15,26,0.97);border:1px solid var(--border2);
  border-radius:16px;padding:20px;width:100%;max-width:320px;
  box-shadow:var(--shadow);animation:fadeUp .2s ease;
}
.sub-modal-box h3{font-size:16px;font-weight:700;margin-bottom:14px}
.badge-options{display:flex;flex-direction:column;gap:8px}
.badge-opt{
  padding:12px;border-radius:10px;border:1px solid var(--border);
  background:var(--glass);cursor:pointer;transition:.15s;
  display:flex;align-items:center;gap:10px;font-size:14px;
}
.badge-opt:hover{background:var(--glass2);border-color:var(--accent)}
.badge-opt.selected{border-color:var(--accent);background:var(--accent3)}
.links-input-wrap{display:flex;flex-direction:column;gap:10px}
.links-input{
  width:100%;padding:12px 14px;background:var(--glass);border:1px solid var(--border2);
  border-radius:10px;color:var(--text);font-size:15px;outline:none;
}
.links-input:focus{border-color:var(--accent)}
.sub-modal-actions{display:flex;gap:8px;margin-top:14px}
.sub-btn{flex:1;padding:10px;border-radius:10px;border:none;font-size:14px;font-weight:600;cursor:pointer;transition:.2s}
.sub-btn-confirm{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff}
.sub-btn-cancel{background:var(--glass2);color:var(--text2)}
.sub-btn-cancel:hover{background:var(--glass3)}

/* SCROLL TO BOTTOM */
.scroll-btn{
  position:absolute;bottom:80px;right:16px;
  width:40px;height:40px;border-radius:50%;
  background:var(--glass2);border:1px solid var(--border2);
  color:var(--text);cursor:pointer;font-size:18px;
  display:none;align-items:center;justify-content:center;
  box-shadow:var(--shadow2);transition:.2s;backdrop-filter:blur(10px);
  z-index:5;
}
.scroll-btn:hover{background:var(--glass3)}
.scroll-btn.show{display:flex}

/* USER MENU */
.user-me-card{
  padding:12px 16px;border-top:1px solid var(--border);
  display:flex;align-items:center;gap:10px;flex-shrink:0;
}
.user-me-av{width:36px;height:36px;border-radius:50%;flex-shrink:0;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:700;color:#fff}
.user-me-info{flex:1;min-width:0}
.user-me-name{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:5px}
.user-me-links{font-size:11px;color:var(--gold);display:flex;align-items:center;gap:3px}
.admin-btn-top{
  padding:4px 10px;border-radius:6px;border:none;font-size:11px;font-weight:700;
  background:rgba(255,215,0,0.15);color:var(--gold);cursor:pointer;
  display:flex;align-items:center;gap:4px;transition:.2s;white-space:nowrap;
}
.admin-btn-top:hover{background:rgba(255,215,0,0.25)}

/* MOBILE OVERLAY */
.sidebar-overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:19;backdrop-filter:blur(4px)}

@media(max-width:640px){
  .sidebar{
    position:fixed;left:-260px;top:0;bottom:0;z-index:20;
    transition:left .3s ease;
    background:rgba(10,10,20,0.97);
    backdrop-filter:blur(40px);
  }
  .sidebar.open{left:0}
  .sidebar-overlay.active{display:block}
  .menu-toggle{display:flex}
  .chat-layout{flex-direction:column}
  .msg-body{max-width:85%}
  .auth-card{padding:28px 20px}
}

/* WELCOME MSG */
.welcome-msg{
  text-align:center;padding:40px 20px;color:var(--text3);
}
.welcome-msg .w-icon{font-size:48px;margin-bottom:12px}
.welcome-msg h3{font-size:18px;color:var(--text2);font-weight:600;margin-bottom:6px}
.welcome-msg p{font-size:14px}

/* COLORS for avatars */
.c0{background:linear-gradient(135deg,#3b82f6,#1d4ed8)}
.c1{background:linear-gradient(135deg,#8b5cf6,#6d28d9)}
.c2{background:linear-gradient(135deg,#ec4899,#be185d)}
.c3{background:linear-gradient(135deg,#f97316,#c2410c)}
.c4{background:linear-gradient(135deg,#10b981,#047857)}
.c5{background:linear-gradient(135deg,#06b6d4,#0e7490)}
.c6{background:linear-gradient(135deg,#f59e0b,#b45309)}
.c7{background:linear-gradient(135deg,#ef4444,#b91c1c)}
</style>
</head>
<body>

<!-- AUTH -->
<div id="authPage">
  <div class="auth-card">
    <div class="auth-logo">
      <div class="auth-logo-icon">✈️</div>
      <h1>RetroGram</h1>
      <p>Общайся. Без границ.</p>
    </div>
    <div class="auth-tabs">
      <button class="auth-tab active" onclick="switchTab('login')">Войти</button>
      <button class="auth-tab" onclick="switchTab('register')">Создать</button>
    </div>
    <div class="auth-field">
      <label>Имя пользователя</label>
      <input type="text" id="authUser" placeholder="username" autocomplete="username" maxlength="32"/>
    </div>
    <div class="auth-field">
      <label>Пароль</label>
      <input type="password" id="authPass" placeholder="••••••••" autocomplete="current-password"/>
    </div>
    <button class="auth-btn" id="authSubmitBtn" onclick="doAuth()">Войти</button>
    <div class="auth-error" id="authError"></div>
  </div>
</div>

<!-- CHAT -->
<div id="chatPage">
  <div class="topbar">
    <button class="icon-btn menu-toggle" onclick="toggleSidebar()" title="Участники">👥</button>
    <div class="topbar-logo">
      <div class="topbar-logo-icon">✈️</div>
      <div>
        <div class="topbar-name">RetroGram</div>
        <div class="topbar-sub" id="topbarSub">Общий чат</div>
      </div>
    </div>
    <div class="topbar-actions">
      <button class="admin-btn-top" id="adminTopBtn" onclick="openAdmin()" style="display:none">👑 Админ</button>
      <button class="icon-btn" onclick="openSettings()" title="Настройки">⚙️</button>
    </div>
  </div>

  <div class="chat-layout">
    <div class="sidebar-overlay" id="sidebarOverlay" onclick="closeSidebar()"></div>
    <div class="sidebar" id="sidebar">
      <div class="sidebar-header">
        <h3>Онлайн</h3>
        <div class="online-count"><span class="online-dot"></span><span id="onlineCount">0</span> пользователей</div>
      </div>
      <div class="user-list" id="userList"></div>
      <div class="user-me-card" id="userMeCard"></div>
    </div>

    <div class="chat-main">
      <div class="messages-wrap" id="msgsWrap">
        <div class="messages-inner" id="msgs">
          <div class="welcome-msg">
            <div class="w-icon">✈️</div>
            <h3>Добро пожаловать в RetroGram</h3>
            <p>Загрузка сообщений...</p>
          </div>
        </div>
      </div>
      <button class="scroll-btn" id="scrollBtn" onclick="scrollToBottom()">↓</button>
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

<!-- PROFILE MODAL -->
<div class="modal-overlay" id="profileModal">
  <div class="modal">
    <div class="modal-header">
      <div class="modal-title">Профиль</div>
      <button class="modal-close" onclick="closeModal('profileModal')">✕</button>
    </div>
    <div class="modal-body" id="profileBody"></div>
  </div>
</div>

<!-- SETTINGS MODAL -->
<div class="modal-overlay" id="settingsModal">
  <div class="modal">
    <div class="modal-header">
      <div class="modal-title">Настройки</div>
      <button class="modal-close" onclick="closeModal('settingsModal')">✕</button>
    </div>
    <div class="modal-body" id="settingsBody"></div>
  </div>
</div>

<!-- ADMIN MODAL -->
<div class="modal-overlay" id="adminModal">
  <div class="modal" style="max-width:560px">
    <div class="modal-header">
      <div class="modal-title">👑 Панель администратора</div>
      <button class="modal-close" onclick="closeModal('adminModal')">✕</button>
    </div>
    <div class="modal-body">
      <div class="admin-msg" id="adminMsg"></div>
      <input class="admin-search" id="adminSearch" placeholder="🔍 Поиск пользователей..." oninput="filterAdminUsers()"/>
      <div id="adminUserList"></div>
      <button class="admin-btn-clear" onclick="adminClearChat()">🗑️ Очистить весь чат</button>
    </div>
  </div>
</div>

<!-- BADGE PICKER -->
<div class="sub-modal" id="badgeModal">
  <div class="sub-modal-box">
    <h3>Выдать значок</h3>
    <div class="badge-options" id="badgeOptions">
      <div class="badge-opt" onclick="selectBadge('developer')"><span style="color:var(--accent)">👨‍💻</span> Разработчик</div>
      <div class="badge-opt" onclick="selectBadge('tester')"><span style="color:var(--purple)">🧪</span> Тестировщик</div>
      <div class="badge-opt" onclick="selectBadge('support')"><span style="color:var(--orange)">🛡️</span> Поддержка</div>
      <div class="badge-opt" onclick="selectBadge(null)"><span>🚫</span> Убрать значок</div>
    </div>
    <div class="sub-modal-actions">
      <button class="sub-btn sub-btn-cancel" onclick="closeSub('badgeModal')">Отмена</button>
    </div>
  </div>
</div>

<!-- LINKS PICKER -->
<div class="sub-modal" id="linksModal">
  <div class="sub-modal-box">
    <h3>💰 Установить Links</h3>
    <div class="links-input-wrap">
      <input class="links-input" type="number" id="linksAmount" placeholder="Количество Links" min="0"/>
    </div>
    <div class="sub-modal-actions">
      <button class="sub-btn sub-btn-cancel" onclick="closeSub('linksModal')">Отмена</button>
      <button class="sub-btn sub-btn-confirm" onclick="confirmLinks()">Применить</button>
    </div>
  </div>
</div>

<script src="/socket.io/socket.io.js"></script>
<script>
const socket = io();
let me = null;
let isAdmin = false;
let currentTab = 'login';
let adminTarget = null;
let allAdminUsers = [];
let isAtBottom = true;

// UTILS
function avatarColor(name){const c=['c0','c1','c2','c3','c4','c5','c6','c7'];let h=0;for(let i=0;i<name.length;i++)h=(h*31+name.charCodeAt(i))&0xffff;return c[h%c.length]}
function avatarLetter(name){return name.charAt(0).toUpperCase()}
function fmtTime(ts){const d=new Date(ts);return d.toLocaleTimeString('ru',{hour:'2-digit',minute:'2-digit'})}
function fmtDate(ts){if(!ts)return'—';return new Date(ts).toLocaleDateString('ru',{day:'numeric',month:'long',year:'numeric'})}
function badgeHtml(badge){
  if(!badge)return'';
  const map={developer:{icon:'👨‍💻',cls:'badge-developer',label:'Разработчик'},tester:{icon:'🧪',cls:'badge-tester',label:'Тестировщик'},support:{icon:'🛡️',cls:'badge-support',label:'Поддержка'},admin:{icon:'👑',cls:'badge-admin',label:'Админ'}};
  const b=map[badge];if(!b)return'';
  return \`<span class="badge \${b.cls}" title="\${b.label}">\${b.icon} \${b.label}</span>\`;
}
function showToast(msg,dur=3000){
  const t=document.getElementById('toast');t.textContent=msg;t.style.display='block';
  setTimeout(()=>t.style.display='none',dur);
}
function autoResize(el){el.style.height='auto';el.style.height=Math.min(el.scrollHeight,120)+'px'}

// AUTH
function switchTab(tab){
  currentTab=tab;
  document.querySelectorAll('.auth-tab').forEach((b,i)=>b.classList.toggle('active',(i===0&&tab==='login')||(i===1&&tab==='register')));
  document.getElementById('authSubmitBtn').textContent=tab==='login'?'Войти':'Зарегистрироваться';
  document.getElementById('authError').style.display='none';
}
function doAuth(){
  const u=document.getElementById('authUser').value.trim();
  const p=document.getElementById('authPass').value;
  if(!u||!p){showAuthErr('Заполните все поля');return}
  socket.emit(currentTab,{username:u,password:p});
}
function showAuthErr(msg){const e=document.getElementById('authError');e.textContent=msg;e.style.display='block'}
document.getElementById('authUser').addEventListener('keydown',e=>{if(e.key==='Enter')document.getElementById('authPass').focus()});
document.getElementById('authPass').addEventListener('keydown',e=>{if(e.key==='Enter')doAuth()});

// SOCKET AUTH EVENTS
socket.on('authError',({message})=>showAuthErr(message));
socket.on('authSuccess',data=>{
  me=data;isAdmin=data.isAdmin;
  document.getElementById('authPage').style.display='none';
  document.getElementById('chatPage').style.display='flex';
  document.getElementById('chatPage').classList.add('active');
  if(isAdmin)document.getElementById('adminTopBtn').style.display='flex';
  renderMe();
});
socket.on('kicked',()=>{showAuthErr('Выполнен вход с другого места');me=null;document.getElementById('chatPage').classList.remove('active');document.getElementById('chatPage').style.display='none';document.getElementById('authPage').style.display='flex'});
socket.on('banned',({reason})=>{showToast('Вы заблокированы: '+(reason||'без причины'),5000);setTimeout(()=>location.reload(),3000)});

// MESSAGES
function renderMsg(msg,prepend=false){
  const wrap=document.getElementById('msgs');
  if(msg.type==='system'){
    const d=document.createElement('div');d.className='sys-msg';d.innerHTML=\`<span>\${msg.text}</span>\`;
    if(prepend)wrap.prepend(d);else wrap.appendChild(d);return;
  }
  const isOwn=me&&msg.username===me.username;
  const av=document.createElement('div');av.className='msg-avatar '+avatarColor(msg.username);av.textContent=avatarLetter(msg.username);av.onclick=()=>openProfile(msg.username);
  const bbl=document.createElement('div');bbl.className='msg-bubble';bbl.innerHTML=msg.text;
  const hdr=document.createElement('div');hdr.className='msg-header';
  const nm=document.createElement('span');nm.className='msg-username';nm.style.color='var(--accent)';nm.textContent=msg.username;nm.onclick=()=>openProfile(msg.username);
  const tm=document.createElement('span');tm.className='msg-time';tm.textContent=fmtTime(msg.timestamp);
  if(msg.badge){const bEl=document.createElement('span');bEl.innerHTML=badgeHtml(msg.badge);hdr.appendChild(bEl)}
  if(msg.links>0){const lEl=document.createElement('span');lEl.className='msg-links';lEl.innerHTML=\`💰\${msg.links}\`;hdr.appendChild(lEl)}
  if(isOwn){hdr.appendChild(tm);hdr.appendChild(nm)}else{hdr.appendChild(nm);hdr.appendChild(tm)}
  const body=document.createElement('div');body.className='msg-body';body.appendChild(hdr);body.appendChild(bbl);
  const d=document.createElement('div');d.className='msg'+(isOwn?' own':'');
  if(!isOwn)d.appendChild(av);d.appendChild(body);if(isOwn)d.appendChild(av);
  if(prepend)wrap.prepend(d);else wrap.appendChild(d);
}

socket.on('messageHistory',msgs=>{
  const wrap=document.getElementById('msgs');wrap.innerHTML='';
  if(msgs.length===0){wrap.innerHTML='<div class="welcome-msg"><div class="w-icon">✈️</div><h3>Начните общение!</h3><p>Вы первый в чате</p></div>';return;}
  msgs.forEach(m=>renderMsg(m));
  scrollToBottom();
});
socket.on('message',msg=>{
  removeWelcome();renderMsg(msg);
  if(isAtBottom)scrollToBottom();
  else document.getElementById('scrollBtn').classList.add('show');
});
socket.on('systemMessage',msg=>{removeWelcome();renderMsg(msg);if(isAtBottom)scrollToBottom()});
socket.on('chatCleared',()=>{document.getElementById('msgs').innerHTML='<div class="welcome-msg"><div class="w-icon">🗑️</div><h3>Чат очищен</h3><p>Начните общение заново</p></div>'});
function removeWelcome(){const w=document.querySelector('.welcome-msg');if(w)w.remove()}

// SCROLL
const msgsWrap=document.getElementById('msgsWrap');
msgsWrap.addEventListener('scroll',()=>{
  const d=msgsWrap.scrollHeight-msgsWrap.scrollTop-msgsWrap.clientHeight;
  isAtBottom=d<60;
  document.getElementById('scrollBtn').classList.toggle('show',!isAtBottom&&msgsWrap.scrollHeight>msgsWrap.clientHeight+100);
});
function scrollToBottom(){msgsWrap.scrollTop=msgsWrap.scrollHeight;isAtBottom=true;document.getElementById('scrollBtn').classList.remove('show')}

// USER LIST
socket.on('userList',users=>{
  document.getElementById('onlineCount').textContent=users.length;
  document.getElementById('topbarSub').textContent=users.length===1?'1 онлайн':users.length+' онлайн';
  const ul=document.getElementById('userList');ul.innerHTML='';
  users.forEach(u=>{
    const isMe=me&&u.username===me.username;
    const d=document.createElement('div');d.className='user-item';d.onclick=()=>{openProfile(u.username);closeSidebar()};
    d.innerHTML=\`<div class="user-avatar \${avatarColor(u.username)}">\${avatarLetter(u.username)}</div>
    <div class="user-info">
      <div class="user-name-row"><span class="user-name">\${u.username}</span>\${isMe?'<span class="me-label">Вы</span>':''}\${u.badge?badgeHtml(u.badge):''}</div>
      \${u.links>0?'<div class="user-links">💰 '+u.links+' Links</div>':''}
    </div>\`;
    ul.appendChild(d);
  });
  if(me){const u2=users.find(u=>u.username===me.username);if(u2){me.links=u2.links;me.badge=u2.badge;renderMe()}}
});
function renderMe(){
  if(!me)return;
  const c=document.getElementById('userMeCard');
  c.innerHTML=\`<div class="user-me-av \${avatarColor(me.username)}">\${avatarLetter(me.username)}</div>
  <div class="user-me-info" style="flex:1;min-width:0">
    <div class="user-me-name">\${me.username}\${me.badge?badgeHtml(me.badge):''}</div>
    \${me.links>0?'<div class="user-me-links">💰 '+me.links+' Links</div>':''}
  </div>\`;
}

// TYPING
let typingTimeout=null;
const inp=document.getElementById('msgInput');
inp.addEventListener('input',()=>{
  autoResize(inp);
  const len=inp.value.length;
  const cc=document.getElementById('charCount');cc.textContent=500-len;cc.className='char-count'+(len>450?' warn':'');
  socket.emit('typing',true);
  clearTimeout(typingTimeout);typingTimeout=setTimeout(()=>socket.emit('typing',false),2000);
});
inp.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();sendMsg()}});
socket.on('typingUpdate',users=>{
  const bar=document.getElementById('typingBar');
  const others=users.filter(u=>u!==me?.username);
  if(others.length===0){bar.innerHTML='';return}
  const names=others.slice(0,3).join(', ')+(others.length>3?'...':'');
  bar.innerHTML=\`<div class="typing-dots"><span></span><span></span><span></span></div><span>\${names} печата\${others.length===1?'ет':'ют'}...</span>\`;
});

// SEND
function sendMsg(){
  const t=inp.value.trim();if(!t)return;
  socket.emit('sendMessage',{text:t});
  inp.value='';inp.style.height='auto';
  document.getElementById('charCount').textContent='500';
  socket.emit('typing',false);clearTimeout(typingTimeout);
}
socket.on('rateLimit',()=>showToast('⚠️ Не так быстро! Подождите немного.',3000));

// SIDEBAR MOBILE
function toggleSidebar(){
  document.getElementById('sidebar').classList.toggle('open');
  document.getElementById('sidebarOverlay').classList.toggle('active');
}
function closeSidebar(){
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebarOverlay').classList.remove('active');
}

// MODALS
function openModal(id){document.getElementById(id).classList.add('active')}
function closeModal(id){document.getElementById(id).classList.remove('active')}
document.querySelectorAll('.modal-overlay').forEach(m=>m.addEventListener('click',e=>{if(e.target===m)closeModal(m.id)}));

// PROFILE
function openProfile(username){
  socket.emit('getProfile',{username});
  openModal('profileModal');
  document.getElementById('profileBody').innerHTML='<div style="text-align:center;padding:30px;color:var(--text3)">Загрузка...</div>';
}
socket.on('profileData',data=>{
  if(!data){document.getElementById('profileBody').innerHTML='<p style="color:var(--text3)">Пользователь не найден</p>';return}
  const pb=document.getElementById('profileBody');
  pb.innerHTML=\`<div class="profile-top">
    <div class="profile-avatar \${avatarColor(data.username)}">\${avatarLetter(data.username)}</div>
    <div class="profile-info">
      <h2>\${data.username}\${data.badge?badgeHtml(data.badge):''}</h2>
      <p>\${data.online?'<span class="online-badge"><span class="online-dot"></span>Онлайн</span>':'<span class="offline-badge">Оффлайн</span>'}</p>
      \${data.banned?'<p style="color:var(--red);font-size:12px;margin-top:4px">🚫 Заблокирован</p>':''}
    </div>
  </div>
  <div class="profile-stats">
    <div class="stat-card"><div class="val">\${data.links||0}</div><div class="lbl">💰 Links</div></div>
    <div class="stat-card"><div class="val">\${fmtDate(data.registered)}</div><div class="lbl">📅 Регистрация</div></div>
  </div>\`;
});

// SETTINGS
function openSettings(){
  const sb=document.getElementById('settingsBody');
  sb.innerHTML=\`
  <div class="settings-me">
    <div class="settings-me-av \${avatarColor(me.username)}">\${avatarLetter(me.username)}</div>
    <div class="settings-me-info">
      <h3>\${me.username}\${me.badge?badgeHtml(me.badge):''}</h3>
      <p style="display:flex;align-items:center;gap:5px">\${me.links>0?'💰 '+me.links+' Links':'0 Links'}</p>
    </div>
  </div>
  <div class="settings-section">
    <h4>Аккаунт</h4>
    <div class="settings-item" onclick="openProfile(me.username);closeModal('settingsModal')">
      <div class="settings-item-icon">👤</div>
      <div class="settings-item-text"><span>Мой профиль</span><small>Посмотреть свой профиль</small></div>
      <div class="settings-val">›</div>
    </div>
    <div class="settings-item">
      <div class="settings-item-icon">💰</div>
      <div class="settings-item-text"><span>Links</span><small>Валюта RetroGram</small></div>
      <div class="settings-val" style="color:var(--gold)">\${me.links||0}</div>
    </div>
    <div class="settings-item">
      <div class="settings-item-icon">🏅</div>
      <div class="settings-item-text"><span>Значок</span><small>Ваш статус в чате</small></div>
      <div class="settings-val">\${me.badge||'Нет'}</div>
    </div>
  </div>
  <div class="settings-section">
    <h4>О приложении</h4>
    <div class="settings-item">
      <div class="settings-item-icon">✈️</div>
      <div class="settings-item-text"><span>RetroGram</span><small>Версия 1.0.0</small></div>
    </div>
    <div class="settings-item">
      <div class="settings-item-icon">📋</div>
      <div class="settings-item-text"><span>Хранение</span><small>Последние 200 сообщений в памяти</small></div>
    </div>
  </div>
  <button class="logout-btn" onclick="logout()">🚪 Выйти из аккаунта</button>\`;
  openModal('settingsModal');
}
function logout(){
  closeModal('settingsModal');
  socket.disconnect();location.reload();
}

// ADMIN
function openAdmin(){
  if(!isAdmin)return;
  socket.emit('admin_getUsers');
  openModal('adminModal');
}
socket.on('adminUserList',users=>{
  allAdminUsers=users;renderAdminUsers(users);
});
function filterAdminUsers(){
  const q=document.getElementById('adminSearch').value.toLowerCase();
  renderAdminUsers(allAdminUsers.filter(u=>u.username.toLowerCase().includes(q)));
}
function renderAdminUsers(users){
  const ul=document.getElementById('adminUserList');
  ul.innerHTML='';
  if(!users.length){ul.innerHTML='<p style="color:var(--text3);text-align:center;padding:20px">Пользователи не найдены</p>';return}
  users.forEach(u=>{
    const d=document.createElement('div');d.className='admin-user-card';
    d.innerHTML=\`<div class="admin-user-top">
      <div class="admin-user-av \${avatarColor(u.username)}">\${avatarLetter(u.username)}</div>
      <div style="flex:1">
        <div class="admin-user-name">\${u.username}\${u.badge?badgeHtml(u.badge):''}\${u.online?'<span class="online-tag">Онлайн</span>':''}\${u.banned?'<span class="banned-tag">Забанен</span>':''}</div>
        <div class="admin-user-meta">Links: \${u.links||0}\${u.banned?' | Причина: '+u.banReason:''}</div>
      </div>
    </div>
    <div class="admin-actions">
      <button class="admin-btn admin-btn-badge" onclick="openBadgePicker('\${u.username}')">🏅 Значок</button>
      <button class="admin-btn admin-btn-links" onclick="openLinksPicker('\${u.username}')">💰 Links</button>
      \${u.banned
        ?'<button class="admin-btn admin-btn-unban" onclick="adminAction(\'admin_unban\',{username:\\'' + u.username + '\\'})">✅ Разбанить</button>'
        :'<button class="admin-btn admin-btn-ban" onclick="openBanPrompt(\\'' + u.username + '\\')">🚫 Забанить</button>'}
    </div>\`;
    ul.appendChild(d);
  });
}
function adminAction(event,data){socket.emit(event,data)}
function openBanPrompt(username){
  const reason=prompt('Причина бана для '+username+' (оставьте пустым для дефолта):');
  if(reason===null)return;
  socket.emit('admin_ban',{username,reason:reason||'нарушение правил'});
}
socket.on('adminMsg',({ok,text})=>{
  const el=document.getElementById('adminMsg');
  el.className='admin-msg '+(ok?'ok':'err');
  el.textContent=(ok?'✅ ':'❌ ')+text;
  el.style.display='block';
  setTimeout(()=>el.style.display='none',3000);
  socket.emit('admin_getUsers');
});
function adminClearChat(){if(confirm('Очистить весь чат? Это действие нельзя отменить.'))socket.emit('admin_clearChat')}

// BADGE PICKER
let badgeTarget=null;
function openBadgePicker(username){badgeTarget=username;document.getElementById('badgeModal').classList.add('active')}
function selectBadge(badge){
  if(!badgeTarget)return;
  socket.emit('admin_setBadge',{username:badgeTarget,badge});
  closeSub('badgeModal');badgeTarget=null;
}
// LINKS PICKER
let linksTarget=null;
function openLinksPicker(username){linksTarget=username;document.getElementById('linksAmount').value='';document.getElementById('linksModal').classList.add('active')}
function confirmLinks(){
  if(!linksTarget)return;
  const amount=parseInt(document.getElementById('linksAmount').value)||0;
  socket.emit('admin_setLinks',{username:linksTarget,amount});
  closeSub('linksModal');linksTarget=null;
}
function closeSub(id){document.getElementById(id).classList.remove('active')}
document.querySelectorAll('.sub-modal').forEach(m=>m.addEventListener('click',e=>{if(e.target===m)m.classList.remove('active')}));
document.getElementById('linksAmount').addEventListener('keydown',e=>{if(e.key==='Enter')confirmLinks()});

// KEYBOARD SHORTCUTS
document.addEventListener('keydown',e=>{if(e.key==='Escape'){document.querySelectorAll('.modal-overlay.active,.sub-modal.active').forEach(m=>m.classList.remove('active'))}});
</script>
</body>
</html>`;

app.get('/', (req, res) => res.send(HTML));
app.get('/favicon.ico', (req, res) => res.status(204).end());

server.listen(PORT, '0.0.0.0', () => {
  console.log(`✈️  RetroGram запущен на порту ${PORT}`);
  console.log(`👑 Имя администратора: ${ADMIN_USERNAME}`);
  console.log(`🔑 Для смены: ADMIN_USERNAME=ВашеИмя node server.js`);
});
