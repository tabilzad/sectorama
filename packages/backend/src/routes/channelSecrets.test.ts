import '../test/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'http';
import type { AddressInfo } from 'net';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { SECRET_MASK, type ChannelType, type NotificationChannel } from '@sectorama/shared';
import { buildApp } from '../app.js';
import { getDb, initDb } from '../db/index.js';
import { drives, notificationChannels } from '../db/schema.js';
import { scanDisks, registerDrives } from '../services/diskDiscovery.js';
import { recordAndDispatch, getAlertHistory } from '../services/notifications/notificationService.js';
import { redactSecretUrl } from '../services/notifications/channelSecrets.js';

/**
 * Channel secrets must never come back from the API, while deliveries and the
 * Test button keep using them. Every channel points at a local server that
 * records what it receives, so the tests can check the real secret arrived.
 */

interface Captured { path: string; headers: IncomingHttpHeaders; body: any }

let app:      FastifyInstance;
let server:   Server;
let base:     string;
let requests: Captured[] = [];

before(async () => {
  initDb();
  await registerDrives(await scanDisks());   // DISK_DISCOVERY_MOCK=true → mock drives, no SMART readings
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      requests.push({ path: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : null });
      // /moved/... answers like a webhook service that only takes https.
      if (req.url?.startsWith('/moved/')) {
        res.writeHead(301, { Location: `https://hooks.example.com${req.url.slice('/moved'.length)}` });
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end('ok');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app  = await buildApp({ logger: false });
  await app.ready();
});

after(async () => {
  await app.close();
  server.closeAllConnections();
  server.close();
});

beforeEach(() => { requests = []; });

// ─── Fixtures ─────────────────────────────────────────────────────────────────

interface Case {
  name:    string;
  type:    ChannelType;
  config:  () => Record<string, any>;
  /** Strings that must never appear in a response. */
  secrets: string[];
  /** Replaces every secret with a new value, starting from the masked config. */
  replace: (masked: Record<string, any>) => Record<string, any>;
  /** True for the request that carries this channel's real secrets. */
  carries: (req: Captured, cfg: Record<string, any>) => boolean;
}

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const pathOf = (url: string) => { const u = new URL(url); return u.pathname + u.search; };

const CASES: Case[] = [
  {
    name:    'Slack',
    type:    'slack',
    config:  () => ({ webhookUrl: `${base}/services/T0/B0/slackSecret1` }),
    secrets: ['slackSecret1'],
    replace: () => ({ webhookUrl: `${base}/services/T0/B0/slackSecret1b` }),
    carries: (req, cfg) => req.path === pathOf(cfg.webhookUrl),
  },
  {
    name:    'Discord',
    type:    'discord',
    config:  () => ({ webhookUrl: `${base}/api/webhooks/123/discordSecret2` }),
    secrets: ['discordSecret2'],
    replace: () => ({ webhookUrl: `${base}/api/webhooks/123/discordSecret2b` }),
    carries: (req, cfg) => req.path === pathOf(cfg.webhookUrl),
  },
  {
    name:    'webhook with basic auth',
    type:    'webhook',
    config:  () => ({
      url:  `${base}/api/webhook/hookSecret3?key=querySecret4`,
      auth: { type: 'basic', username: 'admin', password: 'basicSecret5' },
    }),
    secrets: ['hookSecret3', 'querySecret4', 'basicSecret5'],
    replace: m => ({ url: `${base}/api/webhook/hookSecret3b`, auth: { ...m.auth, password: 'basicSecret5b' } }),
    carries: (req, cfg) => req.path === pathOf(cfg.url) && req.headers.authorization === basic(cfg.auth.username, cfg.auth.password),
  },
  {
    name:    'webhook with a bearer token',
    type:    'webhook',
    config:  () => ({ url: `${base}/api/webhook/hookSecret6`, auth: { type: 'bearer', token: 'bearerSecret7' } }),
    secrets: ['hookSecret6', 'bearerSecret7'],
    replace: () => ({ url: `${base}/api/webhook/hookSecret6b`, auth: { type: 'bearer', token: 'bearerSecret7b' } }),
    carries: (req, cfg) => req.path === pathOf(cfg.url) && req.headers.authorization === `Bearer ${cfg.auth.token}`,
  },
  {
    name:    'ntfy',
    type:    'ntfy',
    config:  () => ({ serverUrl: base, topic: 'nas-alerts', token: 'tk_ntfySecret8' }),
    secrets: ['tk_ntfySecret8'],
    replace: m => ({ ...m, token: 'tk_ntfySecret8b' }),
    carries: (req, cfg) => req.body?.topic === cfg.topic && req.headers.authorization === `Bearer ${cfg.token}`,
  },
  {
    name:    'Gotify',
    type:    'gotify',
    config:  () => ({ serverUrl: `${base}/gotify`, token: 'gotifySecret9' }),
    secrets: ['gotifySecret9'],
    replace: m => ({ ...m, token: 'gotifySecret9b' }),
    carries: (req, cfg) => req.path === '/gotify/message' && req.headers['x-gotify-key'] === cfg.token,
  },
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

const json = <T = any>(res: LightMyRequestResponse) => JSON.parse(res.body) as T;

function assertNoSecrets(res: LightMyRequestResponse, secrets: string[], what: string): void {
  for (const secret of secrets) assert.ok(!res.body.includes(secret), `${what} leaks ${secret}: ${res.body}`);
}

async function create(c: Case, config: unknown = c.config()): Promise<NotificationChannel> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/notifications/channels', payload: { name: c.name, type: c.type, config } });
  assert.equal(res.statusCode, 201, res.body);
  assertNoSecrets(res, c.secrets, `POST ${c.name}`);
  return json<NotificationChannel>(res);
}

const put = (id: number, payload: Record<string, unknown>) =>
  app.inject({ method: 'PUT', url: `/api/v1/notifications/channels/${id}`, payload });

async function savedConfig(id: number): Promise<Record<string, any>> {
  const row = await getDb().query.notificationChannels.findFirst({ where: eq(notificationChannels.id, id) });
  assert.ok(row);
  return JSON.parse(row.config);
}

// ─── Masking ──────────────────────────────────────────────────────────────────

describe('secret URL masking', () => {
  it('keeps scheme, host, port and the path up to the secret segment', () => {
    assert.equal(redactSecretUrl('https://discord.com/api/webhooks/123/abcDEF'), `https://discord.com/api/webhooks/123/${SECRET_MASK}`);
    assert.equal(redactSecretUrl('https://hooks.slack.com/services/T0/B0/XyZ'), `https://hooks.slack.com/services/T0/B0/${SECRET_MASK}`);
    assert.equal(redactSecretUrl('http://ha.local:8123/api/webhook/my-id'), `http://ha.local:8123/api/webhook/${SECRET_MASK}`);
  });

  it('masks every query value, drops the fragment and keeps a trailing slash', () => {
    assert.equal(
      redactSecretUrl('https://n8n.example.com/webhook/abc/?token=t0k&wait=true#frag'),
      `https://n8n.example.com/webhook/${SECRET_MASK}/?token=${SECRET_MASK}&wait=${SECRET_MASK}`,
    );
  });

  it('leaves a URL with no path and no query as it is', () => {
    assert.equal(redactSecretUrl('https://example.com/'), 'https://example.com/');
  });

  it('is deterministic, so an unchanged value sent back can be recognised', () => {
    const url = 'https://discord.com/api/webhooks/1/abc?thread_id=9';
    assert.equal(redactSecretUrl(url), redactSecretUrl(url));
  });
});

// ─── API responses ────────────────────────────────────────────────────────────

describe('channel API responses', () => {
  for (const c of CASES) {
    it(`never return the secrets of a ${c.name} channel`, async () => {
      const created = await create(c);
      assert.ok(JSON.stringify(created.config).includes(SECRET_MASK), JSON.stringify(created.config));

      const list = await app.inject({ method: 'GET', url: '/api/v1/notifications/channels' });
      assert.equal(list.statusCode, 200);
      assertNoSecrets(list, c.secrets, `GET ${c.name}`);
      assert.deepEqual(json<NotificationChannel[]>(list).find(ch => ch.id === created.id)?.config, created.config);

      const renamed = await put(created.id, { name: 'renamed' });
      assert.equal(renamed.statusCode, 200, renamed.body);
      assertNoSecrets(renamed, c.secrets, `PUT ${c.name}`);
    });
  }

  it('keep server URLs and the ntfy topic readable', async () => {
    const created = await create(CASES.find(c => c.type === 'ntfy')!);
    assert.deepEqual(created.config, { serverUrl: base, topic: 'nas-alerts', token: SECRET_MASK });
  });
});

// ─── Editing ──────────────────────────────────────────────────────────────────

describe('editing a channel with masked secrets', () => {
  for (const c of CASES) {
    it(`keeps the saved secrets of a ${c.name} channel when they come back masked`, async () => {
      const created = await create(c);
      const res     = await put(created.id, { name: 'edited', config: created.config });
      assert.equal(res.statusCode, 200, res.body);
      assertNoSecrets(res, c.secrets, `PUT ${c.name}`);
      assert.deepEqual(await savedConfig(created.id), c.config());
    });

    it(`replaces the saved secrets of a ${c.name} channel with new values`, async () => {
      const created = await create(c);
      const next    = c.replace(created.config as Record<string, any>);
      const res     = await put(created.id, { config: next });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(await savedConfig(created.id), next);
      // The new values extend the old ones, so this covers both.
      assertNoSecrets(res, c.secrets, `PUT ${c.name}`);
    });
  }

  it('asks for the value when the authentication type changed', async () => {
    const c       = CASES.find(x => x.name === 'webhook with basic auth')!;
    const created = await create(c);
    const masked  = created.config as Record<string, any>;
    const res     = await put(created.id, { config: { url: masked.url, auth: { type: 'bearer', token: SECRET_MASK } } });
    assert.equal(res.statusCode, 400);
    assert.match(json(res).error, /Enter the bearer token/);
    assert.deepEqual(await savedConfig(created.id), c.config());
  });

  it('drops a masked credential the new authentication type does not use', async () => {
    const c       = CASES.find(x => x.name === 'webhook with a bearer token')!;
    const created = await create(c);
    const masked  = created.config as Record<string, any>;
    const res     = await put(created.id, { config: { url: masked.url, auth: { ...masked.auth, type: 'none' } } });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(await savedConfig(created.id), { url: c.config().url, auth: { type: 'none' } });
    assertNoSecrets(res, c.secrets, `PUT ${c.name}`);
  });

  it('does not hand a saved token to a server the channel was just pointed at', async () => {
    const ntfy    = CASES.find(x => x.type === 'ntfy')!;
    const created = await create(ntfy);
    const moved   = await put(created.id, { config: { ...created.config, serverUrl: 'https://ntfy.attacker.example' } });
    assert.equal(moved.statusCode, 400);
    assert.match(json(moved).error, /Enter the access token again/);
    assert.deepEqual(await savedConfig(created.id), ntfy.config());

    const hook     = CASES.find(x => x.name === 'webhook with a bearer token')!;
    const original = await create(hook);
    const res      = await put(original.id, {
      config: { url: 'https://hooks.attacker.example/x', auth: (original.config as Record<string, any>).auth },
    });
    assert.equal(res.statusCode, 400);
    assert.match(json(res).error, /Enter the bearer token again/);
    assert.deepEqual(await savedConfig(original.id), hook.config());
  });

  it('keeps a saved token when the server URL only gains a trailing slash', async () => {
    const ntfy    = CASES.find(x => x.type === 'ntfy')!;
    const created = await create(ntfy);
    const res     = await put(created.id, { config: { ...created.config, serverUrl: `${base}/` } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await savedConfig(created.id)).token, 'tk_ntfySecret8');
  });

  it('refuses a masked URL that no longer matches the saved one', async () => {
    const c       = CASES.find(x => x.type === 'discord')!;
    const created = await create(c);
    const res     = await put(created.id, { config: { webhookUrl: `https://discord.example/api/webhooks/123/${SECRET_MASK}` } });
    assert.equal(res.statusCode, 400);
    assert.match(json(res).error, /Paste the full Discord webhook URL/);
    assert.deepEqual(await savedConfig(created.id), c.config());
  });
});

describe('creating a channel', () => {
  for (const [type, config, message] of [
    ['gotify',  { serverUrl: 'http://127.0.0.1:9', token: SECRET_MASK }, /Enter the application token/],
    ['ntfy',    { serverUrl: 'http://127.0.0.1:9', topic: 't', token: SECRET_MASK }, /Enter the access token/],
    ['webhook', { url: 'http://127.0.0.1:9/hook', auth: { type: 'bearer', token: SECRET_MASK } }, /Enter the bearer token/],
    ['webhook', { url: 'http://127.0.0.1:9/hook', auth: { type: 'basic', username: 'u', password: SECRET_MASK } }, /Enter the password/],
    ['discord', { webhookUrl: `http://127.0.0.1:9/api/webhooks/1/${SECRET_MASK}` }, /Paste the full Discord webhook URL/],
  ] as const) {
    it(`refuses the mask as a ${type} secret`, async () => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/notifications/channels', payload: { name: 'x', type, config } });
      assert.equal(res.statusCode, 400);
      assert.match(json(res).error, message);
    });
  }
});

// ─── Deliveries ───────────────────────────────────────────────────────────────

describe('deliveries after an edit with masked secrets', () => {
  it('the Test button sends with the real saved secrets', async () => {
    for (const c of CASES) {
      const created = await create(c);
      assert.equal((await put(created.id, { name: 'edited', config: created.config })).statusCode, 200);
      requests = [];
      const res = await app.inject({ method: 'POST', url: `/api/v1/notifications/channels/${created.id}/test` });
      assert.equal(res.statusCode, 200, `${c.name}: ${res.body}`);
      assert.ok(requests.some(r => c.carries(r, c.config())), `${c.name}: ${JSON.stringify(requests)}`);
    }
  });

  it('alerts are delivered with the real saved secrets', async () => {
    for (const c of CASES) {
      const created = await create(c);
      assert.equal((await put(created.id, { config: created.config })).statusCode, 200);
    }
    const drive = await getDb().query.drives.findFirst({ where: eq(drives.devicePath, '/dev/mock0') });
    assert.ok(drive);
    requests = [];
    await recordAndDispatch({
      type: 'drive_missing', driveId: drive.driveId, driveSerial: drive.serialNumber, driveModel: drive.model,
      message: 'Gone.', timestamp: new Date().toISOString(),
    });
    for (const c of CASES) {
      assert.ok(requests.some(r => c.carries(r, c.config())), `${c.name}: ${JSON.stringify(requests.map(r => r.path))}`);
    }
  });
});

describe('delivery errors', () => {
  it('never show the secret part of a webhook URL, even where the server redirects', async () => {
    const discord = CASES.find(x => x.type === 'discord')!;
    const config  = { webhookUrl: `${base}/moved/api/webhooks/123/movedSecret10` };
    const created = await create({ ...discord, secrets: ['movedSecret10'] }, config);

    const res = await app.inject({ method: 'POST', url: `/api/v1/notifications/channels/${created.id}/test` });
    assert.equal(res.statusCode, 502);
    assertNoSecrets(res, ['movedSecret10'], 'Test');
    assert.ok(json(res).error.includes(`redirected (301) to https://hooks.example.com/api/webhooks/123/${SECRET_MASK}`), res.body);

    const drive = await getDb().query.drives.findFirst({ where: eq(drives.devicePath, '/dev/mock0') });
    await recordAndDispatch({
      type: 'drive_missing', driveId: drive!.driveId, driveSerial: drive!.serialNumber, driveModel: drive!.model,
      message: 'Gone again.', timestamp: new Date().toISOString(),
    }, { onlyChannelId: created.id });
    const [entry] = await getAlertHistory(1);
    const lastError = entry?.deliveries.find(d => d.channelId === created.id)?.lastError ?? '';
    assert.match(lastError, /redirected \(301\)/);
    assert.ok(!lastError.includes('movedSecret10'), lastError);
  });
});
