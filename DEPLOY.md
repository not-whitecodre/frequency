# Running Frequency online

Frequency normally runs on a device in the room, with no internet. You can also run the same server on the internet, so people who aren't on the same Wi-Fi can use it. In the Android app, switch **Online** and enter the server's address.

An online server is one small process that keeps spaces in memory and saves them, so there must be **exactly one copy** of it. There are two ways to run it:

- **Cloudflare (free, no card)**: the recommended way if you don't want to pay. See below.
- **Docker** on any host that gives you a persistent disk and HTTPS. Most of those cost money.

## Cloudflare (free)

Cloudflare's free plan can run Frequency: the chat client is served from their network, and a single Durable Object holds every space and WebSocket. It runs the same `server/hub.js` as everything else, and saves spaces to the object's own storage, so they survive restarts. No card is needed.

```bash
npx wrangler login           # once; opens your browser
npm run cf:deploy
```

Wrangler prints your address, `https://frequency.<your-name>.workers.dev`. Check it:

```bash
curl https://<your-address>/healthz
node scripts/contract.mjs https://<your-address>
```

The Android app connects to its built-in online address and doesn't let people change it. The address is set in `public/js/config.js` (currently this project's own deployment, `https://chat.frequencychat.workers.dev`). If you deploy your own, change it there and rebuild the app. If you leave it empty, the app asks for an address instead.

To try it on your computer first, run `npm run cf:dev` and open `http://127.0.0.1:8787`.

**Free-plan limits** (checked December 2026, and Cloudflare changes them, so look at the [pricing page](https://developers.cloudflare.com/durable-objects/platform/pricing) if something stops working):

- 100,000 requests a day and 13,000 GB-s of Durable Object time a day. Incoming chat messages count as one request per 20. Files from `public/` don't count against the Worker allowance. One always-connected object uses roughly 10,800 GB-s a day, so it fits, but a very busy server would not.
- When a daily limit runs out, chat operations fail until it resets at 00:00 UTC. Nothing is lost.
- If you outgrow it, Cloudflare's paid plan starts at a few dollars a month with no code changes.

**Deploys restart the chat object.** Cloudflare keeps a Durable Object on its old code while anyone is connected, so `cf:deploy` stamps each deploy and the object restarts itself when it sees a newer stamp. People are disconnected for a moment and reconnect on their own; saved spaces are kept.

**Settings** are in `cloudflare/wrangler.toml`: `MAX_PER_IP` (connections per address) and `MAX_SPACES`. People's real addresses come from Cloudflare's own header, so there is no `TRUST_PROXY` here.

**Different from the Docker server:** dead connections (a phone that left the Wi-Fi without saying goodbye) are noticed when Cloudflare closes them, not by a 15-second ping, so someone may show as online a little longer.

## Docker

### What it needs

- Somewhere that runs a Docker container and can attach a persistent volume.
- HTTPS. Browsers and the app only open secure WebSockets (`wss://`) to a public address. Most hosts give you this for free; otherwise put Caddy or nginx in front.
- 256 MB of memory is plenty. The server holds at most 100 spaces, each keeping its last 200 messages.

### Try it on your computer

```bash
docker build -t frequency .
docker run -p 3000:3000 -v frequency-data:/data frequency
node scripts/contract.mjs http://127.0.0.1:3000    # optional end-to-end check
```

Open `http://localhost:3000`. Stop and start the container: your spaces are still there, because they live in the `frequency-data` volume.

### Settings

These are environment variables. The Dockerfile already sets sensible values.

| Variable       | Default (in Docker)   | What it does |
| -------------- | --------------------- | ------------ |
| `PORT`         | `3000`                | Port inside the container. |
| `PUBLIC_MODE`  | `1`                   | Marks this as an internet server. The app stops showing a Wi-Fi join address. |
| `TRUST_PROXY`  | `1`                   | Reads each person's real address from `X-Forwarded-For`, which your host's proxy sets. Needed for the per-address limit to work. **Turn it off if nothing sits in front of the server**, or anyone can fake their address. |
| `MAX_PER_IP`   | `30`                  | Most simultaneous connections from one address. |
| `MAX_SPACES`   | `100`                 | Most spaces on the server in total. |
| `DATA_FILE`    | `/data/state.json`    | Where spaces are saved. Set to `none` for a throwaway server that forgets everything on restart. |

Spaces nobody has touched for 60 days are dropped when the server starts.

### Fly.io example

`deploy/fly.toml` is ready to use. Change `app` to a name of your own, then:

```bash
fly launch --no-deploy --copy-config      # pick a region near your people
fly volumes create frequency_data --size 1
fly deploy
```

Your address is `https://<app>.fly.dev`. Put it in `public/js/config.js` and rebuild the app (or leave that empty to be asked).

Two settings in that file matter. Don't change them:

- `auto_stop_machines = "off"` and `min_machines_running = 1`: the server must stay awake, or live chats drop.
- One machine only. Spaces live in one process, so a second copy would be a separate, empty server.

### Any other host

The same rules apply anywhere: run the image, mount a volume on `/data`, keep one copy running, serve it over HTTPS, and pass `TRUST_PROXY=1` when a proxy is in front. The container listens on port 3000 and answers `GET /healthz` for health checks.

### Checking a deployment

```bash
curl https://<your-address>/healthz            # {"ok":true,"spaces":0,"users":0}
node scripts/contract.mjs https://<your-address>
```

The contract check creates one space, sends a message and deletes the space again, so it's safe to run on a live server.

## Good to know

- **Redeploying keeps spaces**, as long as the volume is kept. Deleting the volume deletes every space.
- **The state file is private.** It's written with owner-only permissions and holds spaces, members and recent messages. Back it up like any other data if it matters.
- **There are no accounts.** People are identified by a random ID stored in their app or browser. Anyone can see and join open spaces that are listed, and private spaces need their code, all subject to that space's rules.
- **Messages are not end-to-end encrypted.** The server can read them. HTTPS protects them in transit only.
