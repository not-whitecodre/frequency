# Frequency

Chat with everyone on the same Wi-Fi. No internet, no accounts, nothing to install for the people joining.

One device on the network runs Frequency (the **host**). Everyone else opens its address in their phone's browser, or scans its QR code, and they're in. It works on a router with no internet connection at all, or on a phone's own hotspot.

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
- **Roles.** Owner, moderators and members. Moderators can mute, remove or ban members, approve join requests, and pin or remove messages.
- **Built for flaky Wi-Fi.** Messages you send while disconnected are queued and sent when you're back. They're never duplicated, and your spaces come back automatically.

## Run it

You need [Node.js](https://nodejs.org) 18 or newer on the host.

```bash
npm install      # once, while you still have internet
npm start
```

The host prints the address people should open, and a QR code:

```
  People on the same Wi-Fi can open:

    http://192.168.0.12:3000
```

Inside the app, **Invite people** shows the same QR code on screen.

### Options

| Variable  | Default | What it does |
| --------- | ------- | ------------ |
| `PORT`    | `3000`  | Port to listen on. |
| `HOST_IP` | auto    | Address to advertise, if auto-detection picks the wrong network (for example, on a laptop with VPN or VM adapters). |

```bash
PORT=8080 HOST_IP=192.168.0.12 npm start
```

### Hosting on an Android phone

1. Install [Termux](https://termux.dev) from F-Droid.
2. In Termux, run `pkg install nodejs git`, then clone or copy this folder and run `npm install`.
3. Connect the phone to the router, or turn on its hotspot and have everyone join that.
4. Run `npm start`. Keep the phone plugged in, and turn off battery optimisation for Termux so it isn't killed in the background. In Termux, `termux-wake-lock` keeps it running with the screen off.

On an Android hotspot the host's address is usually `192.168.43.1`, and it stays the same every time.

### Keep the address stable

Routers can hand the host a different IP each day. In the router's settings, reserve an address for the host (often called *DHCP reservation* or *static lease*), so the QR code and saved links keep working.

## Good to know

- **It's plain `http`.** Local networks don't have certificates, so browsers treat the page as insecure. Chat works fine, but browser features that need HTTPS (installing as an app, keeping the screen awake) aren't available. People can still add it to their home screen as a shortcut.
- **The host must stay awake.** If the host sleeps or closes, everyone disconnects until it's back. Clients reconnect by themselves.
- **Nothing is stored on disk.** Spaces and messages live in the host's memory and are gone when it restarts. Each space keeps its latest 200 messages.
- **Phones may leave Wi-Fi with no internet.** If someone keeps dropping off, have them turn off "Switch to mobile data" or "Smart network switch". The in-app **Can't connect?** page walks through this.

## Development

```bash
npm run dev      # restarts on file changes
npm test         # hub, network and WebSocket tests
```

- `server/hub.js` holds all chat logic: spaces, roles, rules and moderation. It's pure, with no sockets or timers, and is covered by `test/hub.test.js`. The wire protocol is documented at the top of the file.
- `server/app.js` wires the hub to HTTP and WebSockets, with a heartbeat to drop dead phones.
- `server/network.js` picks the address to advertise, skipping Docker, VM and VPN adapters.
- `public/` is the client: plain ES modules, no build step, with fonts bundled so it works offline.

Fonts: [Bricolage Grotesque](https://github.com/ateliertriay/bricolage) and [DM Mono](https://github.com/googlefonts/dm-mono), both under the SIL Open Font License.
