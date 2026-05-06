# RetroGram
A private DM messenger with glassmorphism dark UI, admin panel, badges, and virtual currency (Links). No group chat — find a user and start a private conversation.

## Run & Operate
- **Start:** `node server.js`
- **Admin username:** set via `ADMIN_USERNAME` env var (default: `RetroGramAdmin`)
- **Port:** 5000

## Stack
- Node.js 20, Express 4, Socket.io 4
- Pure HTML/CSS/JS frontend (embedded in server.js template string)
- In-memory storage only — no database

## Where things live
- `server.js` — entire app (backend + embedded frontend HTML/CSS/JS)
- `package.json` — dependencies (express, socket.io)

## Architecture decisions
- Frontend is embedded as a template literal string in server.js so the entire app is one copyable file
- Passwords hashed with SHA-256 + static salt (no bcrypt to keep zero-dependency friction)
- Admin access checked server-side by matching socket's username to `ADMIN_USERNAME`
- Private messages stored in-memory: `privateMessages[key]` where key = sorted usernames joined with `:`
- No group chat — all messaging is private DM only

## Product
- Register / Login with username + password (Telegram-style UI)
- After login: contacts screen — search any registered user and open a private DM
- Private real-time DMs via Socket.io (per-user message history, typing indicators)
- Bottom navigation bar: Чаты | Профиль | Настройки | 👑 Панель (admin only)
- Profile viewer (badge, Links balance, registration date, online status) with "Написать" button
- Admin panel: stats (total/online/banned), search by username, assign badges, set Links, ban/unban

## User preferences
- All UI text in Russian
- Single-file deployment (everything in server.js)
- Bottom navbar instead of sidebar

## Gotchas
- Data resets on server restart (in-memory only)
- Admin username must be registered as a normal user first, then has admin access automatically
- Change `ADMIN_USERNAME` env var before first run if you want a custom admin name
- DMs are delivered in real-time only if recipient is online; history is always stored
