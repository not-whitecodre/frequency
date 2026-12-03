// Tiny DOM helpers. All user text goes through text nodes, never innerHTML.

const SVG_NS = 'http://www.w3.org/2000/svg';

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') {
      for (const [p, val] of Object.entries(v)) {
        if (p.startsWith('--')) el.style.setProperty(p, val);
        else el.style[p] = val;
      }
    } else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  add(el, kids);
  return el;
}

// Replaces an element's children like replaceChildren, but skips false and null the way h() does, so
// `condition && h(...)` doesn't print the word "false" on screen.
export function fill(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
}

function add(el, kids) {
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
}

export function icon(name, cls = 'ic') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

// ---- identity colours --------------------------------------------------------

export function hash(str) {
  let x = 2166136261;
  for (let i = 0; i < str.length; i++) {
    x ^= str.charCodeAt(i);
    x = Math.imul(x, 16777619);
  }
  return x >>> 0;
}

// Every space gets its own orb, derived from its code, so it is the same on every phone.
export function orb(code, size = 52, extra = '') {
  const n = hash(code);
  const h1 = n % 360;
  const h2 = (h1 + 40 + ((n >> 9) % 60)) % 360;
  const h3 = (h1 + 180 + ((n >> 17) % 90)) % 360;
  return h('span', {
    class: `orb ${extra}`.trim(),
    'aria-hidden': 'true',
    style: {
      width: `${size}px`,
      height: `${size}px`,
      background: `radial-gradient(circle at 28% 22%, hsl(${h2} 95% 80%), transparent 55%), radial-gradient(circle at 78% 82%, hsl(${h3} 85% 52%), transparent 60%), hsl(${h1} 88% 62%)`,
    },
  });
}

export function hue(uid) {
  return hash(uid) % 360;
}

export function avatar(name, uid, cls = 'av') {
  return h('span', { class: cls, style: { '--hue': hue(uid) }, 'aria-hidden': 'true' }, initial(name));
}

export function initial(name) {
  return [...(name || '?').trim()][0]?.toUpperCase() ?? '?';
}

// ---- time --------------------------------------------------------------------

export function clock(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 864e5);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
}

export function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

export function newId() {
  if (globalThis.crypto?.randomUUID) {
    try {
      return crypto.randomUUID();
    } catch {
      /* not available on plain http in some browsers */
    }
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- toasts ------------------------------------------------------------------

export function toast(text, kind = '') {
  const box = document.getElementById('toasts');
  const el = h('div', { class: `toast ${kind}`.trim() }, text);
  box.append(el);
  requestAnimationFrame(() => el.classList.add('in'));
  setTimeout(() => {
    el.classList.remove('in');
    setTimeout(() => el.remove(), 250);
  }, 3200);
}

// ---- bottom sheets -----------------------------------------------------------

let closeCurrent = null;

export function sheet(label, build) {
  closeCurrent?.();
  const prevFocus = document.activeElement;
  const panel = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': label, tabindex: '-1' });
  const wrap = h('div', { class: 'sheet-wrap' }, h('div', { class: 'backdrop', onclick: () => close() }), panel);

  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  function close() {
    if (closeCurrent !== close) return;
    closeCurrent = null;
    document.removeEventListener('keydown', onKey);
    wrap.classList.remove('open');
    setTimeout(() => wrap.remove(), 220);
    if (prevFocus?.isConnected) prevFocus.focus?.({ preventScroll: true });
  }

  panel.append(h('div', { class: 'grab-zone', 'aria-hidden': 'true' }, h('div', { class: 'grab' })), build(close));
  enableSwipeDown(panel, wrap, close);
  document.body.append(wrap);
  document.addEventListener('keydown', onKey);
  closeCurrent = close;
  requestAnimationFrame(() => {
    wrap.classList.add('open');
    panel.focus({ preventScroll: true });
  });
  // Focus the first field only after the sheet has finished sliding up, so the
  // keyboard opening and the sheet opening don't fight each other.
  const first = panel.querySelector('[autofocus]');
  if (first) {
    setTimeout(() => {
      if (closeCurrent === close && first.isConnected) first.focus({ preventScroll: true });
    }, 340);
  }
  return close;
}

// Drag the sheet down to dismiss it. Starts only from the grab area, or anywhere
// when the sheet is scrolled to the top, so it never fights with scrolling or typing.
function enableSwipeDown(panel, wrap, close) {
  let startY = 0;
  let startT = 0;
  let dy = 0;
  let dragging = false;
  let pointer = null;

  panel.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('input, textarea, button, a, [role="switch"]')) return;
    const fromGrab = e.target.closest('.grab-zone');
    if (!fromGrab && panel.scrollTop > 0) return;
    pointer = e.pointerId;
    startY = e.clientY;
    startT = performance.now();
    dy = 0;
    dragging = false;
  });

  panel.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pointer) return;
    const d = e.clientY - startY;
    if (!dragging) {
      if (d < 8) {
        if (d < -8) pointer = null; // an upward drag is a scroll, not a dismiss
        return;
      }
      dragging = true;
      panel.setPointerCapture?.(e.pointerId);
      panel.classList.add('dragging');
    }
    dy = Math.max(0, d);
    panel.style.transform = `translateY(${dy}px)`;
    wrap.style.setProperty('--drag', String(Math.min(1, dy / 300)));
  });

  const end = (e) => {
    if (e.pointerId !== pointer) return;
    pointer = null;
    if (!dragging) return;
    dragging = false;
    panel.classList.remove('dragging');
    const speed = dy / Math.max(1, performance.now() - startT);
    if (dy > 110 || (dy > 40 && speed > 0.6)) {
      panel.style.transform = 'translateY(100%)';
      close();
    } else {
      panel.style.transform = '';
    }
    wrap.style.removeProperty('--drag');
  };
  panel.addEventListener('pointerup', end);
  panel.addEventListener('pointercancel', end);
}

export function closeSheet() {
  closeCurrent?.();
}

// Two-button confirmation, used instead of window.confirm.
export function confirmSheet({ title, body, action, danger = false, onConfirm }) {
  sheet(title, (close) =>
    h('div', { class: 'sheet-body' },
      h('h3', { class: 'sheet-title' }, title),
      body && h('p', { class: 'sheet-text' }, body),
      h('div', { class: 'sheet-actions' },
        h('button', { class: 'btn ghost', type: 'button', onclick: close }, 'Cancel'),
        h('button', {
          class: `btn ${danger ? 'danger-fill' : 'zap'}`,
          type: 'button',
          autofocus: true,
          onclick: () => {
            close();
            onConfirm();
          },
        }, action),
      ),
    ),
  );
}

// Copy that also works on plain http, where navigator.clipboard is unavailable.
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  const area = h('textarea', { style: { position: 'fixed', opacity: '0', top: '0' }, readonly: true });
  area.value = text;
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}
