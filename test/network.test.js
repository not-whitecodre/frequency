import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lanAddresses, publicUrls } from '../server/network.js';

const v4 = (address, internal = false) => ({ family: 'IPv4', address, internal });

test('real Wi-Fi wins over VM, container and VPN interfaces', () => {
  const ifaces = {
    lo: [v4('127.0.0.1', true)],
    vmnet1: [v4('192.168.219.1')],
    docker0: [v4('172.17.0.1')],
    vmnet8: [v4('172.16.123.1')],
    wlp1s0: [v4('10.219.85.202'), { family: 'IPv6', address: 'fe80::1', internal: false }],
    tailscale0: [v4('100.64.0.2')],
  };
  assert.deepEqual(lanAddresses(ifaces).map((a) => a.address), ['10.219.85.202']);
});

test('Android hotspot and wired interfaces are found; Wi-Fi ranks first', () => {
  const ifaces = { eth0: [v4('192.168.1.20')], ap0: [v4('192.168.43.1')], wlan0: [v4('10.0.0.7')] };
  assert.deepEqual(lanAddresses(ifaces).map((a) => a.address), ['192.168.43.1', '10.0.0.7', '192.168.1.20']);
});

test('link-local addresses are skipped', () => {
  assert.deepEqual(lanAddresses({ wlan0: [v4('169.254.3.4')] }), []);
});

test('HOST_IP overrides detection', () => {
  assert.deepEqual(publicUrls(3000, { HOST_IP: '192.168.0.50' }, {}), ['http://192.168.0.50:3000']);
  assert.deepEqual(publicUrls(3000, {}, { wlan0: [v4('192.168.0.9')] }), ['http://192.168.0.9:3000']);
});
