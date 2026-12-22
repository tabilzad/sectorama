import '../../test/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'http';
import type { AddressInfo } from 'net';
import type { Alert, BenchmarkCompletePayload, ChannelType } from '@sectorama/shared';
import { createChannel } from './channelFactory.js';
import { sendOptions } from './alertPresentation.js';

/**
 * Every channel is pointed at a local server that records the request it
 * receives, so these tests check the exact payload each service would get.
 */

interface Captured { method: string; path: string; headers: IncomingHttpHeaders; body: any }

let server: Server;
let base:   string;
let requests: Captured[] = [];
/** How the server answers: a status and body, or 'hang' to never answer. */
let reply: { status: number; body: string } | 'hang' = { status: 200, body: 'ok' };

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      requests.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : null });
      if (reply === 'hang') return;
      res.statusCode = reply.status;
      res.end(reply.body);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => { server.closeAllConnections(); server.close(); });

beforeEach(() => {
  requests = [];
  reply = { status: 200, body: 'ok' };
});

const alert = (patch: Partial<Alert> = {}): Alert => ({
  type:        'drive_missing',
  driveId:     3,
  driveSerial: 'WD-ABC123',
  driveModel:  'WDC WD40EFRX',
  message:     'Drive WDC WD40EFRX (WD-ABC123) is no longer present.',
  timestamp:   '2026-11-29T02:00:00.000Z',
  ...patch,
});

const report: BenchmarkCompletePayload = {
  event:         'benchmark_complete',
  timestamp:     '2026-11-29T03:00:00.000Z',
  scheduleLabel: 'Weekly',
  run:   { id: 42, startedAt: 'x', completedAt: 'y', durationSeconds: 754, status: 'completed', errorMessage: null, numPoints: 11 },
  drive: { id: 3, vendor: 'WDC', model: 'WD40EFRX', serialNumber: 'WD-ABC123', capacityGb: 4000, type: 'HDD' },
};

const channel = (type: ChannelType, config: unknown) => createChannel(type, config);
const only = (): Captured => { assert.equal(requests.length, 1); return requests[0]!; };

// ─── Discord ──────────────────────────────────────────────────────────────────

describe('Discord', () => {
  it('posts one colour-coded embed to the webhook', async () => {
    await channel('discord', { webhookUrl: `${base}/api/webhooks/1/abc` }).send(alert());
    const req = only();
    assert.equal(req.path, '/api/webhooks/1/abc');
    const embed = req.body.embeds[0];
    assert.equal(embed.title, '❌ Drive missing');
    assert.equal(embed.color, 0xe74c3c);
    assert.equal(embed.description, alert().message);
    assert.deepEqual(embed.fields.slice(0, 2).map((f: any) => [f.name, f.value]), [['Drive', 'WDC WD40EFRX'], ['Serial', 'WD-ABC123']]);
    assert.equal(embed.timestamp, alert().timestamp);
  });

  it('shows the change of a SMART attribute', async () => {
    await channel('discord', { webhookUrl: `${base}/h` }).send(alert({
      type: 'smart_attribute', attribute: 'Reallocated_Sector_Ct', previousValue: 8, value: 12,
    }));
    const fields = only().body.embeds[0].fields;
    assert.deepEqual(fields.at(-1), { name: 'Reallocated_Sector_Ct', value: '8 → 12', inline: true });
    assert.equal(only().body.embeds[0].color, 0xf39c12);
  });

  it('cuts text Discord would reject instead of losing the message', async () => {
    await channel('discord', { webhookUrl: `${base}/h` }).send(alert({ message: 'x'.repeat(5000) }));
    assert.equal(only().body.embeds[0].description.length, 4096);
  });

  it('sends benchmark reports as an info embed', async () => {
    await channel('discord', { webhookUrl: `${base}/h` }).sendBenchmarkReport(report);
    const embed = only().body.embeds[0];
    assert.equal(embed.title, '✅ Benchmark complete');
    assert.equal(embed.color, 0x3498db);
    assert.ok(embed.fields.some((f: any) => f.name === 'Duration' && f.value === '12m 34s'));
  });
});

// ─── ntfy ─────────────────────────────────────────────────────────────────────

describe('ntfy', () => {
  it('publishes JSON to the server root with the topic, at urgent priority for critical alerts', async () => {
    await channel('ntfy', { serverUrl: `${base}/`, topic: 'nas-alerts' }).send(alert());
    const req = only();
    assert.equal(req.path, '/');
    assert.equal(req.body.topic, 'nas-alerts');
    assert.equal(req.body.title, 'Drive missing');
    assert.equal(req.body.priority, 5);
    assert.deepEqual(req.body.tags, ['rotating_light', 'sectorama']);
    assert.match(req.body.message, /no longer present\.\n\nDrive: WDC WD40EFRX\nSerial: WD-ABC123/);
    assert.equal(req.headers.authorization, undefined);
  });

  it('sends the access token when one is set', async () => {
    await channel('ntfy', { serverUrl: base, topic: 't', token: 'tk_secret' }).send(alert());
    assert.equal(only().headers.authorization, 'Bearer tk_secret');
  });

  it('sends recoveries and reports quietly', async () => {
    const ntfy = channel('ntfy', { serverUrl: base, topic: 't' });
    await ntfy.send(alert({ type: 'drive_returned', message: 'back' }));
    await ntfy.sendBenchmarkReport(report);
    assert.deepEqual(requests.map(r => r.body.priority), [3, 2]);
  });
});

// ─── Gotify ───────────────────────────────────────────────────────────────────

describe('Gotify', () => {
  it('posts to /message with the application token and a markdown body', async () => {
    await channel('gotify', { serverUrl: `${base}/gotify/`, token: 'AppTok' }).send(alert({
      type: 'temperature', value: 56, threshold: 50, message: 'Too hot',
    }));
    const req = only();
    assert.equal(req.path, '/gotify/message');
    assert.equal(req.headers['x-gotify-key'], 'AppTok');
    assert.equal(req.body.title, '🌡️ Drive temperature high');
    assert.equal(req.body.priority, 5);
    assert.match(req.body.message, /\*\*Temperature:\*\* 56 °C {2}\n\*\*Threshold:\*\* 50 °C/);
    assert.equal(req.body.extras['client::display'].contentType, 'text/markdown');
  });

  it('pops up critical alerts', async () => {
    await channel('gotify', { serverUrl: base, token: 't' }).send(alert({ type: 'smart_error', message: 'FAILED' }));
    assert.equal(only().body.priority, 8);
  });
});

// ─── Slack and webhook ────────────────────────────────────────────────────────

describe('Slack', () => {
  it('labels each alert by its own type, not every one as a SMART error', async () => {
    const slack = channel('slack', { webhookUrl: `${base}/s` });
    await slack.send(alert());
    await slack.send(alert({ type: 'drive_returned', message: 'back' }));
    await slack.send(alert({ type: 'smart_attribute', attribute: 'Current_Pending_Sector', previousValue: 0, value: 3, message: 'grew' }));
    assert.deepEqual(requests.map(r => r.body.blocks[0].text.text), ['❌ Drive missing', '✅ Drive is back', '⚠️ SMART attribute warning']);
    assert.equal(requests[0]!.body.text, `❌ Drive missing: ${alert().message}`);
  });
});

describe('webhook', () => {
  it('posts the alert object unchanged, with the configured authentication', async () => {
    await channel('webhook', { url: `${base}/hook`, auth: { type: 'basic', username: 'u', password: 'p' } }).send(alert());
    const req = only();
    assert.deepEqual(req.body, alert());
    assert.equal(req.headers.authorization, `Basic ${Buffer.from('u:p').toString('base64')}`);
  });
});

// ─── Failures ─────────────────────────────────────────────────────────────────

describe('failed deliveries', () => {
  it('report the status and the start of the answer, which usually names the problem', async () => {
    reply = { status: 401, body: '{"error":"unauthorized","message":"invalid token"}' };
    await assert.rejects(
      channel('gotify', { serverUrl: base, token: 'bad' }).send(alert()),
      /Gotify POST failed: 401 Unauthorized — \{"error":"unauthorized","message":"invalid token"\}/,
    );
  });

  it('give up on a server that never answers instead of holding up other alerts', async () => {
    const saved = sendOptions.timeoutMs;
    sendOptions.timeoutMs = 200;
    reply = 'hang';
    try {
      const started = Date.now();
      await assert.rejects(channel('ntfy', { serverUrl: base, topic: 't' }).send(alert()), /ntfy POST failed: no answer within 200 ms/);
      assert.ok(Date.now() - started < 5_000);
    } finally {
      sendOptions.timeoutMs = saved;
    }
  });
});

describe('Test button samples', () => {
  it('read as a test, not as a failing drive', async () => {
    const sample = alert({ type: 'smart_error', test: true, message: 'This is a test notification from Sectorama.' });
    await channel('discord', { webhookUrl: `${base}/h` }).send(sample);
    await channel('ntfy', { serverUrl: base, topic: 't' }).send(sample);
    const [discord, ntfy] = requests;
    assert.equal(discord!.body.embeds[0].title, '🔔 Test notification');
    assert.equal(discord!.body.embeds[0].color, 0x3498db);
    assert.equal(ntfy!.body.title, 'Test notification');
    assert.equal(ntfy!.body.priority, 2);
  });

  it('carry test: true to webhook receivers', async () => {
    await channel('webhook', { url: `${base}/hook`, auth: { type: 'none' } }).send(alert({ test: true }));
    assert.equal(only().body.test, true);
  });
});

describe('delivery safety', () => {
  it('reports a redirect as a failure instead of following it as a GET', async () => {
    reply = { status: 301, body: '' };
    const redirecting = createServer((req, res) => {
      req.resume();
      res.writeHead(301, { Location: 'https://ntfy.example.org/' });
      res.end();
    });
    await new Promise<void>(resolve => redirecting.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`;
    try {
      const err = await channel('ntfy', { serverUrl: url, topic: 't' }).send(alert()).then(() => null, (e: Error) => e);
      assert.ok(err, 'a redirect must not count as delivered');
      assert.ok(err!.message.includes('redirected (301) to https://ntfy.example.org/'), err!.message);
    } finally {
      redirecting.closeAllConnections();
      redirecting.close();
    }
  });

  it('names the cause when a server cannot be reached, without the URL credentials', async () => {
    const err = await channel('webhook', { url: 'http://user:secret@127.0.0.1:9/hook', auth: { type: 'none' } })
      .send(alert()).then(() => null, (e: Error) => e);
    assert.ok(err);
    assert.ok(!err!.message.includes('secret'), err!.message);
    assert.ok(err!.message.startsWith('Webhook POST failed: '), err!.message);
  });

  it('masks the secret part of a webhook URL that fetch names in its error', async () => {
    const err = await channel('discord', { webhookUrl: 'http://user:pw@127.0.0.1:9/api/webhooks/1/s3cretToken' })
      .send(alert()).then(() => null, (e: Error) => e);
    assert.ok(err);
    assert.ok(!err!.message.includes('s3cretToken'), err!.message);
    assert.ok(err!.message.includes('/api/webhooks/1/********'), err!.message);
  });

  it('explains a refused connection', async () => {
    // A port that was free a moment ago refuses connections.
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));

    const err = await channel('ntfy', { serverUrl: `http://127.0.0.1:${port}`, topic: 't' })
      .send(alert()).then(() => null, (e: Error) => e);
    assert.ok(err!.message.includes('ECONNREFUSED'), err!.message);
  });
});
