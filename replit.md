# RetroGram
A private DM messenger with glassmorphism dark UI, admin panel, badges, virtual currency (Links), premium subscription, and gift system.

## Run & Operate
- **Start:** `node server.js`
- **Admin username:** set via `ADMIN_USERNAME` env var (default: `RetroGramAdmin`)
- **Port:** 5000
- **Premium price:** 100 Links (hardcoded as `PREMIUM_PRICE`)

## Stack
- Node.js 20, Express 4, Socket.io 4
- Pure HTML/CSS/JS frontend (embedded in server.js template string)
- In-memory storage only — no database

## Where things live
- `server.js` — entire app (backend + embedded frontend HTML/CSS/JS)
- `package.json` — dependencies (express, socket.io)

## Architecture decisions
- Frontend is embedded as a template literal string in server.js so the entire app is one copyable file
- Passwords hashed with SHA-256 + static salt
- Admin access checked server-side by matching socket's username to `ADMIN_USERNAME`
- Private messages stored in-memory: `privateMessages[key]` where key = sorted usernames joined with `:`
- Favorites (self-chat) key: `username:fav:username` — always shown pinned in chat list
- Gift catalog stored in `giftCatalog` object; gifts received stored in `users[u].giftsReceived[]`
- No group chat — all messaging is private DM only

## Product
- Register / Login (Telegram-style UI)
- **Чаты view:** Избранное always pinned; conversation partners shown below; search finds any user
- **Избранное:** self-chat created on registration; receives system messages (premium purchase, gift received)
- **DM chat:** real-time via Socket.io; badge shown only near username in topbar (not inside message)
- Click topbar in chat → opens user profile
- **Profile:** badge, premium status, Links balance, registration date, received gifts grid, send gift button
- **Premium:** buy for 100 Links in Settings → shows ⭐ badge everywhere; confirmation sent to Избранное
- **Gifts:** admin creates gifts (emoji, optional photo URL, price); users send from profile; shown in recipient profile; gift msg in DM
- **Admin panel tabs:** Пользователи (ban/badge/links) | Подарки (add/remove gift catalog)
- Bottom nav: Чаты | Профиль | Настройки | 👑 Панель (admin only)

## User preferences
- All UI text in Russian
- Single-file deployment (everything in server.js)
- Bottom navbar instead of sidebar

## Gotchas
- Data resets on server restart (in-memory only)
- Admin username must be registered as a normal user first
- Badges shown ONLY near nickname (contacts list, topbar, profile) — never inside message bubbles
- openedDMs Set on client tracks conversation partners (resets on page reload)
