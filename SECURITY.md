# Security policy

Sectorama runs as a privileged container with direct access to the host's drives and, for now, has no login. Please
read the [security model](#security-model) before deploying it, and report vulnerabilities privately as described
below.

## Supported versions

| Version                                 | Security fixes |
|-----------------------------------------|----------------|
| Latest release                          | Yes            |
| Release candidates of the next release  | Best effort    |
| Older releases                          | No             |

Fixes land on `master` and ship in a new release; older releases are not patched. If you can, check that a problem
still exists in the latest release before reporting it.

## Reporting a vulnerability

**Do not open a public issue, discussion or pull request for a vulnerability.** Report it privately through GitHub
instead:

1. Open the **Security** tab of the [sectorama repository](https://github.com/tabilzad/sectorama).
2. Click **Report a vulnerability**.
3. Fill in the form and submit it. The report stays private between you and the maintainer.

The form is also reachable directly at <https://github.com/tabilzad/sectorama/security/advisories/new>. If the button
is missing, open an issue that asks for a private way to get in touch, and leave every detail of the problem out of it.

### What to include

- The Sectorama version (shown at the bottom of every page and returned by `GET /api/v1/health`) and how it is
  installed: one of the compose files, the Unraid stack, a plain `docker run`, or from source.
- What an attacker can do and from where: from the same network, from a web page opened in a browser on that network,
  or from the internet.
- Steps to reproduce or a proof of concept. Mock mode (`DISK_DISCOVERY_MOCK=true`) runs the app with synthetic drives,
  which is often enough to show a problem without touching real ones.
- Relevant logs, requests and responses, with tokens, passwords and webhook URLs removed.
- Whether, and under which name, you would like to be credited.

### What to expect

- Sectorama is maintained by a single volunteer. Acknowledgement is best effort, aiming for about a week.
- Once a report is confirmed, progress is shared in the private advisory, where you can discuss the fix and test it
  before release.
- Disclosure is coordinated: please keep the details private until a release with the fix is published. The advisory
  is published after that, crediting you unless you prefer otherwise.
- If a report is out of scope or not a vulnerability, you will be told why.

## Security model

Sectorama is built for a home or small-office NAS on a trusted local network. In its current form:

- **There is no built-in login yet.** Anyone who can reach its port can use the whole UI and API: scan for drives,
  start benchmarks, change settings, relabel and reorder drives, add, change or delete schedules, notification channels
  and alert settings, and delete benchmark history or shorten how long SMART history is kept.
- **The container is privileged.** Every compose file that runs the app, the Unraid stack included, sets
  `privileged: true`, which gives the container every device under the host's `/dev`, and the app runs as root inside
  it. `smartctl` and `fio` need this raw device access. Treat control of the container as root access to the host.
- **Benchmarks and SMART polls only read.** Benchmarks run `fio` with `--readonly` and only sequential and random read
  jobs. SMART polls ask `smartctl` to report (`--scan`, `--info`, `--xall`) and change no drive settings.
- **Traffic is plain HTTP.** The server listens on every interface, on port 8888 by default, without TLS.
- **Secrets are stored unencrypted.** Notification channel tokens, passwords and webhook URLs, and the Web Push
  private key, live in the SQLite database under `/data`. The API never returns the channel secrets (they read
  `********`), but anyone who can read the `/data` volume or its backups can.

To reduce exposure:

- **Do not expose port 8888 to the internet**, and do not forward it on a router.
- For remote access, use a VPN (WireGuard, Tailscale or similar) or a reverse proxy that requires authentication and
  terminates TLS.
- If the bundled InfluxDB is used, keep its port unpublished, as `docker-compose.prod.yml` and
  `docker-compose.unraid.yml` do. Choose a long random `INFLUXDB_TOKEN` and a non-default `INFLUXDB_ADMIN_PASSWORD`
  before the first start: InfluxDB applies both only when it sets up an empty volume. On an existing install, change
  the password with `influx user password --name admin` inside the InfluxDB container.
- Keep the image up to date.

## Scope

The trusted-network model holds only if nobody outside that network can act through it, so reports like these are in
scope:

- **Reaching the API through a browser:** ways a web page or another site can read from or act on the API through the
  browser of someone on the network, for example cross-site request forgery, DNS rebinding or cross-site WebSocket
  hijacking.
- **Secrets exposure:** the API, UI, live feed, logs or error responses revealing saved channel tokens, passwords or
  secret webhook URLs, the InfluxDB token or the Web Push private key.
- **Command or argument injection** into `smartctl` or `fio`, for example through values sent to the API or data
  reported by a drive.
- **Container escape helpers:** anything that turns use of the UI or API into running commands, writing to a drive, or
  reading or writing files outside what its features need, such as path traversal or a file write outside `/data`.
- **Cross-site scripting** in the UI, for example through drive labels, channel names or data reported by a drive.
- **Vulnerable dependencies** in the published images, when Sectorama actually reaches the vulnerable code.

These are known limitations, not vulnerabilities:

- Anyone on the trusted network can use the UI and API without logging in. This is by design until login ships.
- The container is privileged and the app runs as root inside it, which raw device access requires.
- Traffic is not encrypted unless a reverse proxy adds TLS.
- Notification channels send requests to whatever URL they are configured with, including addresses on the local
  network.
- Benchmarks load a drive and spin it up if it is asleep, and anyone on the network can start one.
- Denial of service from inside the trusted network, and problems that need prior control of the host, Docker or the
  `/data` volume.
