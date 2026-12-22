import * as os from 'os';
import * as fs from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { EnvironmentInfo } from '@sectorama/shared';

const execFileAsync = promisify(execFile);

/**
 * Release this build reports: the APP_VERSION build argument of the Docker
 * image, or 'dev' when it is unset or blank (local builds and running from
 * source).
 *
 * CI passes the git tag ("v0.1.0"). The leading "v" is dropped when a digit
 * follows, so the version reads "0.1.0" as in package.json and the Docker image
 * tags. Any other value, such as 'dev', is reported unchanged.
 */
export function appVersion(): string {
  const version = process.env['APP_VERSION'] || 'dev';
  return /^v\d/.test(version) ? version.slice(1) : version;
}

function readSwap(): { total: number; active: boolean } {
  try {
    const lines = fs.readFileSync('/proc/swaps', 'utf8').split('\n').slice(1).filter(Boolean);
    let totalKiB = 0;
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 3) totalKiB += parseInt(parts[2], 10) || 0;
    }
    return { total: totalKiB * 1024, active: totalKiB > 0 };
  } catch {
    return { total: 0, active: false };
  }
}

async function getFioVersion(): Promise<string> {
  try {
    const { stdout } = await execFileAsync('fio', ['--version']);
    return stdout.trim();
  } catch {
    return 'unknown';
  }
}

export async function gatherEnvironmentInfo(): Promise<EnvironmentInfo> {
  const swap = readSwap();
  const fioVersion = await getFioVersion();
  return {
    osType:         os.type(),
    osRelease:      os.release(),
    osArch:         os.arch(),
    fioVersion,
    appVersion:     appVersion(),
    ramTotalBytes:  os.totalmem(),
    swapTotalBytes: swap.total,
    swapActive:     swap.active,
  };
}
