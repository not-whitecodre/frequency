# Frequency

Chat for people on the same Wi-Fi, with no internet, no accounts and nothing to install for the people joining. It can also run on an online server when you want to reach people who aren't in the same place.

One device on the network is the **host**. Everyone else opens its address in their phone's browser, or scans its QR code, and they're in. It works on a router with no internet connection at all.

## Why it exists

Plenty of places have a local network but no data: a hall, a lab, a workshop, an event venue, a rural office. Normal chat apps go silent there. Frequency only needs the local network.

## What you can do

- **Spaces.** Anyone can start a space and becomes its owner. Open spaces show up on everyone's nearby list. Private ones are joined with a 6-character code.
- **Rules per space**, set by the owner:
  - Who can get in: anyone, people with a PIN, or only people the owner approves
  - Whether it shows on the nearby list
  - Who can post: everyone, or moderators only (announcement mode)
  - Slow mode, maximum message length, read receipts
  - Quick replies: one-tap buttons for things people say a lot
- **Replies, edits, deletes and reactions.** Reply to a specific message (swipe it right, or use the message menu) and the quote shows above your message; tap the quote to jump to the original. Edit your own messages (marked "edited"), delete them (everyone sees "This message was deleted", and the text is erased from the server), and react with one of six emoji.
- **Pins, forwarding, mentions, typing and search.** Moderators can pin up to five messages (the banner shows the newest and opens the list). Forward a message to another space you're in (it says who wrote it). Type `@` to mention someone: they get a highlight, and an `@` badge on the space if they're elsewhere. You can see who is typing, and search a space's recent messages.
- **Roles.** Owner, moderators and members. Moderators can mute, remove or ban members, approve join requests, and pin or remove messages.
- **Built for flaky Wi-Fi.** Messages you send while disconnected are queued and sent when you're back. They're never duplicated, and your spaces come back automatically.
- **Spaces survive restarts.** They're saved to disk on the host, so closing the app or rebooting the phone doesn't wipe them.

## Ways to run it

| | Who hosts | Internet needed | Setup |
| --- | --- | --- | --- |
| **Android app** | A phone on the Wi-Fi | No | Install the app, open it |
| **Node server** | Any computer on the Wi-Fi | No | `npm install`, `npm start` |
| **Online server** | A container on the internet | Yes | See [DEPLOY.md](DEPLOY.md) |

People joining never install anything. They scan the QR code or type the address in a browser.

### Android host app

The app in `android-host/` runs the whole server on the phone and opens straight into the chat.

1. Connect the phone to the router (or turn on its hotspot).
2. Open **Frequency**. Tap **Invite people** to show the QR code and address.
3. Keep the phone charged. A notification shows while it's hosting, and the app keeps running with the screen off.
4. The first time it hosts, the app asks to run without battery limits, because phones that stop background apps aggressively (Xiaomi, Oppo, Huawei and others) can otherwise stop the host when the screen is off. On Xiaomi, Redmi and Poco it also links to the autostart switch. If you said "Not now", the **Hosting** sheet has a **Keep hosting running** link.

The app has a **Local / Online** switch. Local means this phone hosts on the Wi-Fi. Online connects the same screens to the built-in online server, and stops hosting. Each server keeps its own identity.

To build it, see [Building the Android app](#building-the-android-app).

### Node server

You need [Node.js](https://nodejs.org) 18 or newer.

```bash
npm install      # once, while you still have internet
npm start
```

The host prints the address people should open, and a QR code:

```
  People on the same Wi-Fi can open:

    http://192.168.0.12:3000
```

| Variable    | Default            | What it does |
| ----------- | ------------------ | ------------ |
| `PORT`      | `3000`             | Port to listen on. |
| `HOST_IP`   | auto               | Address to advertise, if auto-detection picks the wrong network (for example, on a laptop with VPN or VM adapters). |
| `DATA_FILE` | `data/state.json`  | Where spaces are saved. `none` for a throwaway server. |

```bash
PORT=8080 HOST_IP=192.168.0.12 npm start
```

### Online server

Deploy it free on Cloudflare (`npm run cf:deploy`), or run the Docker image on any host that gives you HTTPS and a persistent disk. Full steps are in [DEPLOY.md](DEPLOY.md).

### Keep the address stable

Routers can hand the host a different IP each day. In the router's settings, reserve an address for the host (often called *DHCP reservation* or *static lease*), so the QR code and saved links keep working.

## Good to know

- **Local mode is plain `http`.** Local networks don't have certificates, so browsers treat the page as insecure. Chat works fine, but browser features that need HTTPS (installing as an app, keeping the screen awake) aren't available. People can still add it to their home screen as a shortcut.
- **The host must stay awake.** If the host sleeps or closes, everyone disconnects until it's back. Clients reconnect by themselves.
- **Each space keeps its latest 200 messages.** Spaces nobody has touched for 60 days are dropped when the host starts.
- **A phone's own hotspot may refuse connections** from the devices using it on some phones. If joiners can't connect to a phone that's hosting on its own hotspot, connect the host and everyone else to a router instead.
- **Phones may leave Wi-Fi with no internet.** If someone keeps dropping off, have them turn off "Switch to mobile data" or "Smart network switch". The in-app **Can't connect?** page walks through this.

## Development

```bash
npm run dev      # restarts on file changes
npm test         # hub, network, WebSocket and client tests
node scripts/contract.mjs http://127.0.0.1:3000   # end-to-end check against any running server
```

- `server/hub.js` holds all chat logic: spaces, roles, rules, moderation and saving. It's pure, with no Node imports, so the same file runs in Node and inside the Android app's QuickJS engine. The wire protocol is documented at the top of the file.
- `server/app.js` wires the hub to HTTP and WebSockets, with a heartbeat to drop dead phones.
- `server/network.js` picks the address to advertise, skipping Docker, VM and VPN adapters.
- `public/` is the client: plain ES modules, no build step, with fonts bundled so it works offline.
- `android-host/` is the Capacitor 8 app. A small Kotlin server serves `public/` and relays WebSockets, `hub.js` runs in QuickJS, and a foreground service keeps it alive.
- `Dockerfile` and `deploy/` are for the online server.

`scripts/contract.mjs` runs the same checks against the Node server, the Docker image or the phone (use `adb forward tcp:3000 tcp:3000` first).

### Building the Android app

You need the Android SDK and **JDK 21** (Capacitor 8 doesn't build with newer JDKs).

```bash
node android-host/scripts/prepare-assets.mjs          # bundles public/ and hub.js
(cd android-host && npx cap sync android)
cd android-host/android
ANDROID_HOME=~/Android/Sdk JAVA_HOME=/path/to/jdk-21 ./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

#### Release build

`./gradlew assembleRelease` makes a smaller, minified, signed APK (about 5 MB, against 16 MB for debug). Signing reads `~/.android/frequency-signing.properties` (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`), which stays outside the repo. Without that file the release APK is unsigned. **Back up the keystore and its passwords**: an app can only be updated by a build signed with the same key, and a debug build can't be installed over a release build (uninstall first).

Fonts: [Bricolage Grotesque](https://github.com/ateliertriay/bricolage) and [DM Mono](https://github.com/googlefonts/dm-mono), both under the SIL Open Font License.
