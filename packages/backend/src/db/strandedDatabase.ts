import fs from 'fs';
import path from 'path';

/** Database file name used when SQLITE_PATH is not set, relative to the working directory. */
const DEFAULT_FILE_NAME = 'sectorama.db';

/**
 * Warning for a database left at the default location while SQLITE_PATH points
 * to a file that does not exist yet, or null when there is nothing to report.
 *
 * This happens when SQLITE_PATH is set after running without it: a source
 * install that starts setting it, or a container that mounts a database at the
 * old default path (/app/sectorama.db; older Docker images did not set
 * SQLITE_PATH). Opening the configured path creates a new, empty database
 * there; this names both files so the existing history can be moved over by
 * hand. Nothing is moved automatically.
 *
 * It cannot help a container recreated from an older image without such a
 * mount: recreating it discarded the writable layer, and the database in /app
 * with it, so there is nothing left to find. That database has to be copied
 * out of the old container before the update.
 *
 * Must be called before the database is opened, which creates the file.
 */
export function strandedDatabaseWarning(configuredPath: string, cwd: string = process.cwd()): string | null {
  if (configuredPath === ':memory:') return null;

  const target = path.resolve(cwd, configuredPath);
  const legacy = path.resolve(cwd, DEFAULT_FILE_NAME);
  // Also covers SQLITE_PATH naming the default location itself.
  if (fs.existsSync(target) || !fs.existsSync(legacy)) return null;

  return [
    `[sectorama] WARNING: no database exists yet at SQLITE_PATH (${target}), but one was found at ${legacy},`,
    'where it is kept when SQLITE_PATH is not set. Starting with a new, empty database; the existing one is left untouched.',
    'To keep its drives, benchmark and SMART history, schedules and settings:',
    '  1. stop Sectorama (or its container)',
    `  2. delete the new, empty database: ${target}, ${target}-wal and ${target}-shm`,
    `  3. move ${legacy} to ${target}, together with ${legacy}-wal and ${legacy}-shm where present,`,
    `     renamed to ${target}-wal and ${target}-shm`,
    '  4. start Sectorama again',
  ].join('\n');
}
