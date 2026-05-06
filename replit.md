# RetroGram
A real-time mini-Telegram messenger with glassmorphism dark UI, admin panel, badges, and virtual currency (Links).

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
- Messages capped at 200 in-memory; rate limit: 5 msgs / 3 sec per socket

## Product
- Register / Login with username + password (Telegram-style UI)
- Real-time group chat via Socket.io WebSocket
- Online users sidebar, typing indicators, auto-scroll
- System notifications for join/leave events
- Profile viewer (badge, Links balance, registration date, online status)
- Settings panel showing account info
- Admin panel: assign badges (Developer/Tester/Support), set Links currency, ban/unban users, clear chat

## User preferences
- All UI text in Russian
- Single-file deployment (everything in server.js)

## Gotchas
- Data resets on server restart (in-memory only)
- Admin username must be registered as a normal user first, then has admin access automatically
- Change `ADMIN_USERNAME` env var before first run if you want a custom admin name
