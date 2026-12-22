import '../test/env.js';
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { initDb } from '../db/index.js';

let app: FastifyInstance;
const originalVersion = process.env['APP_VERSION'];

before(async () => {
  initDb();
  app = await buildApp({ logger: false });
  await app.ready();
});

after(async () => {
  await app.close();
});

afterEach(() => {
  if (originalVersion === undefined) delete process.env['APP_VERSION'];
  else process.env['APP_VERSION'] = originalVersion;
});

const get = async () => {
  const res = await app.inject({ method: 'GET', url: '/api/v1/health' });
  assert.equal(res.statusCode, 200);
  return JSON.parse(res.body) as { status: string; version: string; timestamp: string };
};

describe('GET /api/v1/health', () => {
  it('reports the version the image was built with', async () => {
    process.env['APP_VERSION'] = '1.2.3';
    const body = await get();
    assert.equal(body.status, 'ok');
    assert.equal(body.version, '1.2.3');
    assert.ok(!Number.isNaN(Date.parse(body.timestamp)));
  });

  it('drops the leading v of a release tag, matching the Docker image tags', async () => {
    process.env['APP_VERSION'] = 'v0.1.0';
    assert.equal((await get()).version, '0.1.0');
  });

  it('keeps the pre-release suffix of a tag', async () => {
    process.env['APP_VERSION'] = 'v0.1.0-rc.1';
    assert.equal((await get()).version, '0.1.0-rc.1');
  });

  it('leaves a value that is not a v-prefixed version unchanged', async () => {
    for (const version of ['dev', 'vnext', 'v', 'V1.2.3', 'abc1234']) {
      process.env['APP_VERSION'] = version;
      assert.equal((await get()).version, version);
    }
  });

  it("reports 'dev' when no version is set", async () => {
    delete process.env['APP_VERSION'];
    assert.equal((await get()).version, 'dev');
  });

  it("reports 'dev' when the version is blank", async () => {
    process.env['APP_VERSION'] = '';
    assert.equal((await get()).version, 'dev');
  });
});
