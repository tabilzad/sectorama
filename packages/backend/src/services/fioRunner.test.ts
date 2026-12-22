import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { interpretFioExit, parseFioOutput, type FioExit } from './fioRunner.js';

// Shapes as fio 3.x prints them with --output-format=json --group_reporting,
// cut down to the fields around the ones the parser reads.

const DEVICE = '/dev/sdb';

const PERCENTILES: Record<string, number> = {
  '1.000000':  4554752,
  '10.000000': 4620288,
  '50.000000': 4816896,
  '90.000000': 5013504,
  '95.000000': 5144576,
  '99.000000': 5865472,
  '99.500000': 7176192,
  '99.900000': 9764864,
  '99.990000': 13697024,
};

const CLAT = { min: 4421632, max: 13697024, mean: 4878213.71, stddev: 192411.37, N: 6144, percentile: PERCENTILES };

/** The read side of a 30 s sequential 1 MiB job at QD1 on a healthy hard drive. */
function readStats(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    io_bytes:  6442450944,
    io_kbytes: 6291456,
    bw_bytes:  214748364,
    bw:        209715,
    iops:      204.799,
    runtime:   30000,
    total_ios: 6144,
    short_ios: 0,
    drop_ios:  0,
    slat_ns:   { min: 6012, max: 41233, mean: 9876.5, stddev: 1203.4, N: 6144 },
    clat_ns:   CLAT,
    lat_ns:    { min: 4432109, max: 13710301, mean: 4888090.21, stddev: 192530.12, N: 6144 },
    bw_min:    196608,
    bw_max:    221184,
    iops_min:  192,
    iops_max:  216,
    ...overrides,
  };
}

/** What fio reports for the read side of a job that did no I/O at all. */
const ZERO_READ = readStats({
  io_bytes: 0, io_kbytes: 0, bw_bytes: 0, bw: 0, iops: 0.0, runtime: 0, total_ios: 0,
  slat_ns:  { min: 0, max: 0, mean: 0, stddev: 0, N: 0 },
  clat_ns:  {
    min: 0, max: 0, mean: 0, stddev: 0, N: 0,
    percentile: Object.fromEntries(Object.keys(PERCENTILES).map(key => [key, 0])),
  },
  lat_ns:   { min: 0, max: 0, mean: 0, stddev: 0, N: 0 },
});

function fioReport(read: Record<string, unknown> = readStats(), error = 0): Record<string, unknown> {
  return {
    'fio version':    'fio-3.38',
    timestamp:        1766397600,
    time:             'Mon Dec 22 10:00:00 2026',
    'global options': {},
    jobs: [{
      jobname:       'sectorama',
      groupid:       0,
      error,
      eta:           0,
      elapsed:       36,
      'job options': {
        name: 'sectorama', filename: DEVICE, rw: 'read', bs: '1048576', iodepth: '1', numjobs: '1',
        direct: '1', ioengine: 'libaio', readonly: '', group_reporting: '', time_based: '',
        runtime: '30', ramp_time: '5', randrepeat: '1',
      },
      read,
      write:         readStats({ io_bytes: 0, io_kbytes: 0, bw_bytes: 0, bw: 0, iops: 0, total_ios: 0 }),
      job_runtime:   30000,
      usr_cpu:       0.41,
      sys_cpu:       1.23,
    }],
    disk_util: [{ name: 'sdb', read_ios: 7168, write_ios: 0, util: 99.71 }],
  };
}

function stdoutOf(report: unknown): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function exit(overrides: Partial<FioExit> = {}): FioExit {
  return { code: 0, signal: null, stdout: stdoutOf(fioReport()), stderr: '', ...overrides };
}

const EXPECTED = {
  bwBps:     209715 * 1024,
  iops:      204.799,
  latMeanNs: 4878213.71,
  latP50Ns:  4816896,
  latP95Ns:  5144576,
  latP99Ns:  5865472,
  latP999Ns: 9764864,
};

const IO_ERROR_STDERR =
  `fio: io_u error on file ${DEVICE}: Input/output error: read offset=2000398934016, buflen=1048576\n` +
  'fio: pid=4711, err=5/file:io_u.c:1889, func=io_u error, error=Input/output error\n';

describe('parseFioOutput', () => {
  it('turns a complete report into bytes per second, IOPS and nanosecond latencies', () => {
    assert.deepEqual(parseFioOutput(fioReport()), EXPECTED);
  });

  it('rejects a report in which the job read nothing', () => {
    assert.throws(() => parseFioOutput(fioReport(ZERO_READ)), /read\.io_bytes must be a positive number, got 0/);
  });

  it('rejects a report missing any of the counters it needs, instead of reading them as zero', () => {
    for (const field of ['io_bytes', 'bw', 'iops']) {
      assert.throws(
        () => parseFioOutput(fioReport(readStats({ [field]: undefined }))),
        new RegExp(`read\\.${field} must be a positive number, got undefined`),
      );
    }
    assert.throws(
      () => parseFioOutput(fioReport(readStats({ clat_ns: { ...CLAT, mean: 0 } }))),
      /read\.clat_ns\.mean must be a positive number, got 0/,
    );
  });

  it('rejects a report without completion-latency percentiles', () => {
    assert.throws(
      () => parseFioOutput(fioReport(readStats({ clat_ns: { ...CLAT, percentile: undefined } }))),
      /percentile\["50\.000000"\] must be a number, got undefined/,
    );
  });

  it('rejects a report missing just one of the four percentiles', () => {
    const without999 = Object.fromEntries(Object.entries(PERCENTILES).filter(([key]) => key !== '99.900000'));
    assert.throws(
      () => parseFioOutput(fioReport(readStats({ clat_ns: { ...CLAT, percentile: without999 } }))),
      /percentile\["99\.900000"\] must be a number, got undefined/,
    );
  });

  it('rejects output that holds no job entries', () => {
    assert.throws(() => parseFioOutput({ jobs: [] }), /no job entries/);
    assert.throws(() => parseFioOutput({}),           /no job entries/);
    assert.throws(() => parseFioOutput(null),         /no job entries/);
  });
});

describe('interpretFioExit', () => {
  it('returns the parsed result when fio exits 0 and the job ran clean', () => {
    assert.deepEqual(interpretFioExit(DEVICE, exit()), EXPECTED);
  });

  it('skips a warning that fio wrote to stdout ahead of the JSON', () => {
    const stdout =
      'note: both iodepth >= 1 and synchronous I/O engine are selected, queue depth will be capped at 1\n' +
      stdoutOf(fioReport());
    assert.deepEqual(interpretFioExit(DEVICE, exit({ stdout })), EXPECTED);
  });

  it('fails a job that hit a read error, with the device, errno and fio\'s own error line', () => {
    // fio still prints a report with the I/O done before the error; it must not be used.
    const partial = readStats({ io_bytes: 3145728, io_kbytes: 3072, bw: 1024, iops: 1, total_ios: 3 });
    assert.throws(
      () => interpretFioExit(DEVICE, exit({ code: 1, stdout: stdoutOf(fioReport(partial, 5)), stderr: IO_ERROR_STDERR })),
      (err: Error) => {
        assert.match(err.message, /^fio failed on \/dev\/sdb \(exit code 1, errno 5\): /);
        assert.match(err.message, /io_u error on file \/dev\/sdb: Input\/output error: read offset=2000398934016/);
        return true;
      },
    );
  });

  it('fails a job whose report carries an errno even when fio exits 0', () => {
    assert.throws(
      () => interpretFioExit(DEVICE, exit({ stdout: stdoutOf(fioReport(readStats(), 5)) })),
      /^Error: fio failed on \/dev\/sdb \(exit code 0, errno 5\)$/,
    );
  });

  it('fails a non-zero exit even when the JSON looks like a valid result', () => {
    assert.throws(
      () => interpretFioExit(DEVICE, exit({ code: 1 })),
      /^Error: fio failed on \/dev\/sdb \(exit code 1\)$/,
    );
  });

  it('fails a job that could not open the device and wrote no report', () => {
    const stderr = 'fio: pid=0, err=2/file:filesetup.c:805, func=open(/dev/sdz), error=No such file or directory\n';
    assert.throws(
      () => interpretFioExit('/dev/sdz', exit({ code: 1, stdout: '', stderr })),
      /^Error: fio failed on \/dev\/sdz \(exit code 1\): fio: pid=0, err=2\/.*error=No such file or directory$/,
    );
  });

  it('fails a job that was killed by a signal', () => {
    assert.throws(
      () => interpretFioExit(DEVICE, exit({ code: null, signal: 'SIGKILL', stdout: '' })),
      /fio failed on \/dev\/sdb \(killed by SIGKILL\)/,
    );
  });

  it('keeps only the end of a long stderr in the message', () => {
    const stderr = IO_ERROR_STDERR.repeat(200) + 'fio: last line\n';
    assert.throws(
      () => interpretFioExit(DEVICE, exit({ code: 1, stderr })),
      (err: Error) => {
        assert.ok(err.message.length < 700, `message is ${err.message.length} characters`);
        assert.match(err.message, /fio: last line$/);
        return true;
      },
    );
  });

  it('fails a clean exit whose report holds no usable numbers, naming the device', () => {
    assert.throws(
      () => interpretFioExit(DEVICE, exit({ stdout: stdoutOf(fioReport(ZERO_READ)) })),
      /fio on \/dev\/sdb produced no usable result: fio JSON read\.io_bytes must be a positive number, got 0/,
    );
  });

  it('fails a clean exit with no JSON or truncated JSON on stdout', () => {
    assert.throws(() => interpretFioExit(DEVICE, exit({ stdout: '' })), /fio exited 0 on \/dev\/sdb with no JSON/);
    assert.throws(
      () => interpretFioExit(DEVICE, exit({ stdout: stdoutOf(fioReport()).slice(0, 300) })),
      /fio output parse failed on \/dev\/sdb/,
    );
  });
});
