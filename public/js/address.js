// Reads the address someone types to join a chat on a Wi-Fi host.
//
// Accepts "192.168.0.12", "192.168.0.12:3000", "http://192.168.0.12:3000/" and a host name such as
// "frequency.local"; the port defaults to 3000. Returns { host, port, url } or { error } with a
// message that says what to fix.

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const NAME = /^[a-z]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;

export const DEFAULT_PORT = 3000;
export const ADDRESS_HELP = 'Type the address shown under the host’s QR code, like 192.168.0.12:3000.';

export function parseHostAddress(input, defaultPort = DEFAULT_PORT) {
  const text = String(input ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .trim();
  if (!text) return { error: ADDRESS_HELP };

  // 10.0.0.5.3000: a dot where the colon belongs.
  const slip = /^(\d{1,3}(?:\.\d{1,3}){3})\.(\d{2,5})$/.exec(text);
  if (slip) return { error: `Use a colon before the port: ${slip[1]}:${slip[2]}` };

  const parts = /^([^:\s]+)(?::(\S*))?$/.exec(text);
  if (!parts) return { error: `That doesn’t look like an address. ${ADDRESS_HELP}` };
  const [, host, portText] = parts;

  if (IPV4.test(host)) {
    if (host.split('.').some((n) => Number(n) > 255)) return { error: 'Each number in the address can only go up to 255.' };
  } else if (!NAME.test(host)) {
    return { error: `That doesn’t look like an address. ${ADDRESS_HELP}` };
  }

  let port = defaultPort;
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
      return { error: 'The port should be a number from 1 to 65535, usually 3000.' };
    }
    port = Number(portText);
  }
  return { host, port, url: `http://${host}:${port}/` };
}
