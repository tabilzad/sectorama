# Changelog

All notable changes to Sectorama are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Git tags, GitHub releases and the
web app's footer show a leading "v" (`v0.1.0`); Docker image tags,
`package.json` and `GET /api/v1/health` use the bare version (`0.1.0`).

## [0.1.0] - Unreleased

Everything since v0.0.5. The release candidates v0.1.0-rc.1 and rc.2 contained
part of it.

### Upgrade steps

1. **Containers without `SQLITE_PATH`: move the database to `/data`.** The
   image now keeps its database at `/data/sectorama.db` instead of
   `/app/sectorama.db`. Installs that already set `SQLITE_PATH`, such as the
   compose files and the Unraid template, need nothing.
   - **Database inside the container** (created with `docker run` or a NAS GUI,
     with nothing mounted at `/app/sectorama.db`): updating recreates the
     container and deletes the old copy. Before updating, stop the container
     and copy the database and its `-wal` and `-shm` files into the host
     folder mapped to `/data` (replace `sectorama` with the container's name
     and `/path/to/data` with that folder):

     ```sh
     docker stop sectorama
     mkdir -p /path/to/data
     docker cp sectorama:/app/sectorama.db     /path/to/data/
     docker cp sectorama:/app/sectorama.db-wal /path/to/data/
     docker cp sectorama:/app/sectorama.db-shm /path/to/data/
     ```

     A `-wal` or `-shm` file that does not exist can be skipped. Then update
     the image with that folder mapped to `/data`.
   - **A file mounted at `/app/sectorama.db`**: the updated image would start
     on a new, empty database. Set `SQLITE_PATH=/app/sectorama.db` to keep
     using the file, or mount the folder holding it (as `sectorama.db`, with
     any `-wal` and `-shm` files) at `/data` instead.
2. **InfluxDB users: keep InfluxDB running, and set `INFLUXDB_URL` and
   `INFLUXDB_TOKEN` explicitly.** The export now turns off when either is
   empty, and `INFLUXDB_URL` no longer defaults to `http://localhost:8086`: an
   install that left it unset to use that address must now set it, or the
   export stops. InfluxDB is still needed for two things:
   - SMART charts of 30 days and longer read from it. A later release imports
     its SMART history into SQLite.
   - Benchmark results recorded before 0.1.0 are imported from InfluxDB in the
     background at startup. Keep InfluxDB reachable until the log reports
     `imported N benchmark run(s)`; until then, runs not yet imported show no
     results while InfluxDB is unreachable.
3. **SMART history in SQLite now grows without limit by default.** To cap it,
   set a limit under *Settings → SMART history* or with
   `SMART_HISTORY_RETENTION_DAYS`.
4. **Channel API responses now mask saved secrets** as `********`. Existing
   channels keep working. Changing a channel's URL means entering its token or
   password again.
5. **`GET /api/v1/health` now includes the version**, for example
   `"version": "0.1.0"`.
6. **Turn on "Slower than usual" for existing alert channels** under
   *Alerts*. New channels get the new alert by default, but channels created
   before it existed are left as they were.

### Added

- Discord, ntfy and Gotify alert channels, each sending alerts at a priority
  that matches their severity (#23).
- A "Drive slower than usual" alert and badge for drives whose benchmark runs
  read more than 20% below their usual speed twice in a row, with a "back to
  normal" follow-up (#26, #27).
- SMART history stored in SQLite, kept in full by default, with an optional
  limit under *Settings → SMART history* (#17, #38).
- "1 year" and "All" ranges for SMART history charts. Long ranges show at most
  500 points, each with its window's average and peak (#19).
- Empty and failed SMART charts say why, with **Show all history** and
  **Retry** buttons (#21).
- An Unraid compose stack, `docker-compose.unraid.yml`, and an install guide
  (#15).
- The running version in `GET /api/v1/health` and in the startup log (#29).
- The GPLv3 license file (#14).

### Changed

- Benchmark results are stored in SQLite. Earlier runs are imported from
  InfluxDB in the background at startup (#18).
- SMART charts of 24 hours and 7 days read every poll from SQLite; longer
  ranges read from InfluxDB and fall back to SQLite while it is down (#19).
- InfluxDB export turns off when `INFLUXDB_URL` or `INFLUXDB_TOKEN` is empty,
  the default `INFLUXDB_URL` is now empty, client retry warnings are quieter,
  and a test pins the exported measurement, tag and field names
  (#37).
- The Docker image keeps its database in `/data`, and the log warns about a
  database left at the old path (#28).
- The `latest` image tag moves only for final releases; pre-release tags
  publish only their exact version (#20).
- Release images are smoke-tested in CI and published only after CI passes on
  the tagged commit (#35).
- CI lints the frontend (#25).

### Fixed

- First-time setup of the bundled InfluxDB no longer fails on fresh installs
  over the format of the retention value (#16).
- SMART polls and live updates keep going while InfluxDB is down or rejects
  its token (#30).
- Benchmarks no longer fail when InfluxDB is down, deleting a run can no longer
  half-fail, and a partial run keeps its speed curve (#18).
- A benchmark run whose fio job fails now ends as failed with fio's error,
  instead of being saved with partial or zero numbers (#33).
- Published images report their release version instead of `dev` (#29).
- The update banner's **Reload** now activates the new version (#36).
- Slack no longer labels most alerts "SMART Health Error", and **Test**
  messages no longer arrive looking like a SMART failure (#23).
- Editing a channel can no longer switch its type and break its deliveries,
  redirects count as failed deliveries instead of losing the alert, failed
  scheduled benchmarks send their report, and the drive page no longer stalls
  for minutes when InfluxDB is slow (#27).
- Smaller fixes: delivery errors name their cause, a counter seen for the first
  time shows its value instead of "0 → 8", and chart notes show the right
  history start and window size (#27).

### Security

- Fastify, `@fastify/static`, `@fastify/websocket`, drizzle-orm, axios and
  react-router-dom are upgraded to clear production advisories (#31).
- The channels API no longer returns saved tokens, passwords or secret webhook
  URLs, and delivery errors mask secret URLs (#32).
- URLs containing a password are refused in channel settings, and credentials
  are removed from error text and logs (#27).
- A security policy, `SECURITY.md`, explains how to report vulnerabilities
  (#39).
- Dependabot and a dependency audit workflow keep dependencies patched
  (#40).

## [0.0.5] and earlier

See the [GitHub releases](https://github.com/tabilzad/sectorama/releases).

[0.1.0]: https://github.com/tabilzad/sectorama/compare/v0.0.5...HEAD
[0.0.5]: https://github.com/tabilzad/sectorama/releases/tag/v0.0.5
