import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { strandedDatabaseWarning } from './strandedDatabase.js';

let cwd: string;
let dataDir: string;

beforeEach(() => {
  cwd     = fs.mkdtempSync(path.join(os.tmpdir(), 'sectorama-cwd-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sectorama-data-'));
});

afterEach(() => {
  fs.rmSync(cwd,     { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const touch = (file: string) => fs.writeFileSync(file, '');

describe('strandedDatabaseWarning', () => {
  it('names both files when the configured database is missing and the default one exists', () => {
    const legacy = path.join(cwd, 'sectorama.db');
    const target = path.join(dataDir, 'sectorama.db');
    touch(legacy);

    const warning = strandedDatabaseWarning(target, cwd);
    assert.ok(warning);
    assert.ok(warning.includes(legacy));
    assert.ok(warning.includes(target));
    assert.ok(warning.includes(`${legacy}-wal`));
    assert.ok(warning.includes(`${target}-shm`));
  });

  it('stays quiet when the configured database already exists', () => {
    touch(path.join(cwd, 'sectorama.db'));
    const target = path.join(dataDir, 'sectorama.db');
    touch(target);

    assert.equal(strandedDatabaseWarning(target, cwd), null);
  });

  it('stays quiet when there is no database at the default location', () => {
    assert.equal(strandedDatabaseWarning(path.join(dataDir, 'sectorama.db'), cwd), null);
  });

  it('stays quiet when the configured path is the default location', () => {
    touch(path.join(cwd, 'sectorama.db'));
    assert.equal(strandedDatabaseWarning('./sectorama.db', cwd), null);
    assert.equal(strandedDatabaseWarning(path.join(cwd, 'sectorama.db'), cwd), null);
  });

  it('ignores an in-memory database', () => {
    touch(path.join(cwd, 'sectorama.db'));
    assert.equal(strandedDatabaseWarning(':memory:', cwd), null);
  });
});
