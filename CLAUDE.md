# Frequency

Chat for people on the same Wi-Fi (no internet needed) or through an online server. General purpose: never tie UI or wording to one use case (the church sound-team idea was only the inspiration).

## Layout
- `server/hub.js` all chat logic (spaces, roles, rules, persistence snapshot/restore). Pure and engine-neutral: no Node imports, so it also runs in QuickJS on Android.
- `server/app.js`, `index.js`, `network.js`, `persist.js`, `engine.js`: Node HTTP + WebSocket server, LAN address detection, state file, QuickJS adapter.
- `public/`: the client (plain ES modules, no build step). `js/app.js` is large; `dom.js` helpers, `net.js` reconnecting socket.
- `android-host/`: Capacitor 8 app; Kotlin server + QuickJS engine + foreground service. See memory `frequency-android-host-build` for build commands.
- `Dockerfile`, `deploy/`: online (public) server.
- `scripts/contract.mjs <url>`: end-to-end check against any running server (Node or the phone).

## Commands
- `npm test` (all must pass), `npm run dev`, `node scripts/contract.mjs http://127.0.0.1:3000`
- Android: prepare-assets, `npx cap sync android`, then Gradle with JDK 21 (see memory for exact commands).

## Rules
- Commit at logical checkpoints; no attribution lines. Never push `main`.
- Mobile-first (320px), no hover-only UI, sentence-case copy, 44px tap targets, smooth single movements (see memory `frequency-ux-feedback`).
- The client test imports `public/js/app.js` as real ES modules in jsdom on purpose (bundlers hide use-before-declaration bugs). Keep it passing.
- A screen with an inner `.scroll` must be exactly viewport-high, or it won't scroll.
