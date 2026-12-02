# Running Frequency online

Frequency normally runs on a device in the room, with no internet. You can also run the same server on the internet, so people who aren't on the same Wi-Fi can use it. In the Android app, switch **Online** and enter the server's address.

An online server is one small Node process in a Docker container. It keeps spaces in memory and saves them to one file, so it needs a **persistent disk** and **exactly one running copy**.

## What it needs

- Somewhere that runs a Docker container and can attach a persistent volume.
- HTTPS. Browsers and the app only open secure WebSockets (`wss://`) to a public address. Most hosts give you this for free; otherwise put Caddy or nginx in front.
- 256 MB of memory is plenty. The server holds at most 100 spaces, each keeping its last 200 messages.

## Try it on your computer

```bash
docker build -t frequency .
docker run -p 3000:3000 -v frequency-data:/data frequency
node scripts/contract.mjs http://127.0.0.1:3000    # optional end-to-end check
```

Open `http://localhost:3000`. Stop and start the container: your spaces are still there, because they live in the `frequency-data` volume.

## Settings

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

## Fly.io example

`deploy/fly.toml` is ready to use. Change `app` to a name of your own, then:

```bash
fly launch --no-deploy --copy-config      # pick a region near your people
fly volumes create frequency_data --size 1
fly deploy
```

Your address is `https://<app>.fly.dev`. Enter it in the app's Online screen.

Two settings in that file matter. Don't change them:

- `auto_stop_machines = "off"` and `min_machines_running = 1`: the server must stay awake, or live chats drop.
- One machine only. Spaces live in one process, so a second copy would be a separate, empty server.

## Any other host

The same rules apply anywhere: run the image, mount a volume on `/data`, keep one copy running, serve it over HTTPS, and pass `TRUST_PROXY=1` when a proxy is in front. The container listens on port 3000 and answers `GET /healthz` for health checks.

## Checking a deployment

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
