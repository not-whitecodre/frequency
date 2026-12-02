// WebSocket client that keeps itself alive on flaky Wi-Fi:
// exponential backoff with jitter, instant retry when the tab comes back or the
// network returns, and a watchdog that catches sockets that died silently.

export class Net {
  // `url` (optional) returns the WebSocket address to use; by default it is the page's own server.
  constructor({ onFrame, onOpen, onStatus, url }) {
    this.urlFor = url;
    this.onFrame = onFrame;
    this.onOpen = onOpen;
    this.onStatus = onStatus;
    this.ws = null;
    this.attempt = 0;
    this.timer = null;
    this.watchdog = null;

    const wake = () => this.check();
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && wake());
    window.addEventListener('online', wake);
    window.addEventListener('focus', wake);
  }

  get url() {
    const custom = this.urlFor?.();
    if (custom) return custom;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/ws`;
  }

  connect() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.ws && this.ws.readyState <= 1) return;
    this.onStatus('connecting');
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch {
      return this.#retry();
    }
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.onOpen();
    };
    ws.onmessage = (e) => {
      clearTimeout(this.watchdog);
      let frame;
      try {
        frame = JSON.parse(e.data);
      } catch {
        return;
      }
      this.onFrame(frame);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.onStatus('offline');
      this.#retry();
    };
    ws.onerror = () => ws.close();
  }

  // Drops the current connection and connects again (for example after changing server).
  restart() {
    clearTimeout(this.timer);
    clearTimeout(this.watchdog);
    this.timer = null;
    this.attempt = 0;
    const old = this.ws;
    this.ws = null;
    if (old) {
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try {
        old.close();
      } catch {
        /* already closed */
      }
    }
    this.connect();
  }

  send(obj) {
    if (this.ws?.readyState !== 1) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  // Called when the app wakes up. If the socket claims to be open, prove it with a
  // cheap request; if nothing comes back quickly, it is a zombie: reconnect.
  check() {
    if (!this.ws) return this.connect();
    if (this.ws.readyState !== 1) return;
    clearTimeout(this.watchdog);
    this.send({ t: 'space.list' });
    this.watchdog = setTimeout(() => {
      const dead = this.ws;
      this.ws = null;
      try {
        dead?.close();
      } catch {
        /* ignore */
      }
      this.onStatus('offline');
      this.connect();
    }, 4000);
  }

  #retry() {
    if (this.timer) return;
    const base = Math.min(8000, 500 * 2 ** this.attempt++);
    const delay = base * (0.7 + Math.random() * 0.6);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }
}
