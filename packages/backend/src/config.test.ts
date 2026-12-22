import './test/env.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeInfluxConfig, parseInfluxConfig } from './config.js';

describe('parseInfluxConfig', () => {
  it('turns the export on when both a URL and a token are set', () => {
    const influx = parseInfluxConfig({ INFLUXDB_URL: 'http://influxdb:8086', INFLUXDB_TOKEN: 'secret' });
    assert.deepEqual(influx, {
      enabled: true, url: 'http://influxdb:8086', token: 'secret', org: 'sectorama', bucket: 'sectorama',
    });
  });

  it('leaves it off with nothing set: there is no default URL any more', () => {
    const influx = parseInfluxConfig({});
    assert.equal(influx.enabled, false);
    assert.equal(influx.url, '');
  });

  it('leaves it off when either one is missing, blank or only whitespace', () => {
    for (const env of [
      { INFLUXDB_URL: 'http://influxdb:8086' },
      { INFLUXDB_URL: 'http://influxdb:8086', INFLUXDB_TOKEN: '' },
      { INFLUXDB_URL: 'http://influxdb:8086', INFLUXDB_TOKEN: '   ' },
      { INFLUXDB_TOKEN: 'secret' },
      { INFLUXDB_URL: '', INFLUXDB_TOKEN: 'secret' },
      { INFLUXDB_URL: ' \t', INFLUXDB_TOKEN: 'secret' },
    ]) {
      assert.equal(parseInfluxConfig(env).enabled, false, JSON.stringify(env));
    }
  });

  it('trims values and a trailing slash, and falls back to the default org and bucket when they are blank', () => {
    const influx = parseInfluxConfig({
      INFLUXDB_URL: ' http://influxdb:8086/ ', INFLUXDB_TOKEN: ' secret ', INFLUXDB_ORG: '', INFLUXDB_BUCKET: '  ',
    });
    assert.deepEqual(influx, {
      enabled: true, url: 'http://influxdb:8086', token: 'secret', org: 'sectorama', bucket: 'sectorama',
    });
    assert.equal(parseInfluxConfig({ INFLUXDB_ORG: 'home', INFLUXDB_BUCKET: 'nas' }).bucket, 'nas');
    assert.equal(parseInfluxConfig({ INFLUXDB_ORG: 'home', INFLUXDB_BUCKET: 'nas' }).org, 'home');
  });
});

describe('describeInfluxConfig', () => {
  const startupLines = (env: NodeJS.ProcessEnv) => describeInfluxConfig(parseInfluxConfig(env));

  it('names the URL and bucket when the export is on, never the token', () => {
    const { status, warning } = startupLines({
      INFLUXDB_URL: 'http://influxdb:8086', INFLUXDB_TOKEN: 'very-secret-token', INFLUXDB_BUCKET: 'nas',
    });
    assert.match(status, /InfluxDB export on/);
    assert.match(status, /http:\/\/influxdb:8086/);
    assert.match(status, /bucket "nas"/);
    assert.doesNotMatch(status, /very-secret-token/);
    assert.equal(warning, null);
  });

  it('leaves out a user name and password written into the URL', () => {
    const { status } = startupLines({ INFLUXDB_URL: 'https://admin:hunter2@influx.example:8086', INFLUXDB_TOKEN: 't' });
    assert.match(status, /at https:\/\/influx\.example:8086$/);
    assert.doesNotMatch(status, /hunter2|admin/);
  });

  it('says the export is off, without a warning, when neither is set', () => {
    const { status, warning } = startupLines({});
    assert.match(status, /InfluxDB export off/);
    assert.equal(warning, null);
  });

  it('warns, naming the missing variable, when only one of the two is set', () => {
    const noToken = startupLines({ INFLUXDB_URL: 'http://influxdb:8086', INFLUXDB_TOKEN: '' });
    assert.match(noToken.status, /export off/);
    assert.match(noToken.warning ?? '', /INFLUXDB_URL is set but INFLUXDB_TOKEN is empty/);

    const noUrl = startupLines({ INFLUXDB_TOKEN: 'very-secret-token' });
    assert.match(noUrl.warning ?? '', /INFLUXDB_TOKEN is set but INFLUXDB_URL is empty/);
    assert.doesNotMatch(noUrl.warning ?? '', /very-secret-token/);
  });
});
