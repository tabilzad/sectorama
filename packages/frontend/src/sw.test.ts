// Loads the real service worker into a stubbed worker scope and checks that
// the update banner's message activates the waiting worker. Workbox only needs
// addEventListener and a few scope properties while the script is evaluated.
//
// Run by Node's own TypeScript support rather than tsx: workbox ships ES
// modules as .js files in packages not marked "type": "module", which Node
// detects as ESM but tsx loads as CommonJS, losing their named exports.
import { test } from 'node:test';
import assert from 'node:assert/strict';

type Listener = (event: { data?: unknown }) => void;

const listeners = new Map<string, Listener[]>();
let skipWaitingCalls = 0;

(globalThis as { self?: unknown }).self = {
  __WB_MANIFEST: [],
  __WB_DISABLE_DEV_LOGS: true,
  location: new URL('http://localhost/sw.js'),
  registration: { scope: 'http://localhost/' },
  clients: { claim: async () => {} },
  skipWaiting: async () => { skipWaitingCalls += 1; },
  addEventListener: (type: string, listener: Listener) => {
    listeners.set(type, [...(listeners.get(type) ?? []), listener]);
  },
};

await import('./sw.ts');

// Only listeners added while the script was first evaluated are used, as in a
// browser. Workbox's routing adds its own message listener, which ignores
// anything but CACHE_URLS.
function sendMessage(data: unknown): void {
  for (const listener of listeners.get('message') ?? []) listener({ data });
}

test('a SKIP_WAITING message activates the waiting worker', () => {
  skipWaitingCalls = 0;
  sendMessage({ type: 'SKIP_WAITING' });
  assert.equal(skipWaitingCalls, 1);
});

test('other messages leave the waiting worker alone', () => {
  skipWaitingCalls = 0;
  for (const data of [{ type: 'GET_VERSION' }, 'SKIP_WAITING', null, undefined]) sendMessage(data);
  assert.equal(skipWaitingCalls, 0);
});
