import { SECRET_MASK } from '@sectorama/shared';
import type { ChannelConfig, ChannelType, NotificationChannel } from '@sectorama/shared';

/**
 * Channel secrets never leave the server. The API has no authentication, so
 * anything it returns is readable by everyone on the network: tokens and
 * passwords are replaced by SECRET_MASK in every response, and so is the part
 * of a Slack, Discord or webhook URL that acts as its credential.
 *
 * Editing works on the masked config: a secret sent back exactly as the API
 * showed it keeps the saved value, anything else replaces it.
 */

interface SecretField {
  /** Where the value sits in the channel config. */
  path:  readonly [string] | readonly [string, string];
  /** A URL whose path or query is the credential, or a secret used as is. */
  kind:  'url' | 'plain';
  /** Names the field in the error asking for its value. */
  label: string;
  /** A webhook credential, only used with this authentication type. */
  authType?: 'basic' | 'bearer';
}

interface ChannelSecrets {
  /**
   * The URL deliveries are sent to. A saved token or password is only kept
   * while it is unchanged; otherwise a request could point the channel at
   * another server, keep the masked token, and have the next delivery or test
   * hand that server the real one.
   */
  destination: string;
  /** URL fields first: a webhook's URL is restored before it is compared as the destination. */
  fields:      SecretField[];
}

const CHANNEL_SECRETS: Record<ChannelType, ChannelSecrets> = {
  slack:   { destination: 'webhookUrl', fields: [{ path: ['webhookUrl'], kind: 'url', label: 'Slack webhook URL' }] },
  discord: { destination: 'webhookUrl', fields: [{ path: ['webhookUrl'], kind: 'url', label: 'Discord webhook URL' }] },
  webhook: {
    destination: 'url',
    fields:      [
      { path: ['url'],              kind: 'url',   label: 'webhook URL' },
      { path: ['auth', 'password'], kind: 'plain', label: 'password',     authType: 'basic' },
      { path: ['auth', 'token'],    kind: 'plain', label: 'bearer token', authType: 'bearer' },
    ],
  },
  ntfy:    { destination: 'serverUrl', fields: [{ path: ['token'], kind: 'plain', label: 'access token' }] },
  gotify:  { destination: 'serverUrl', fields: [{ path: ['token'], kind: 'plain', label: 'application token' }] },
};

/**
 * A secret URL with its credential masked: scheme, host, port and the path up
 * to its last segment stay readable, the last non-empty path segment and every
 * query value become SECRET_MASK, and the fragment is dropped. A URL with an
 * empty path and no query comes back unchanged (normalised). Deterministic, so
 * an unchanged value sent back can be recognised.
 *
 *   https://discord.com/api/webhooks/123/abc  →  https://discord.com/api/webhooks/123/********
 */
export function redactSecretUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return SECRET_MASK;
  }
  url.username = '';
  url.password = '';
  url.hash     = '';

  const segments = url.pathname.split('/');
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i] !== '') {
      segments[i] = SECRET_MASK;
      break;
    }
  }
  url.pathname = segments.join('/');

  const query = new URLSearchParams();
  for (const key of url.searchParams.keys()) query.append(key, SECRET_MASK);
  url.search = query.toString();

  return url.toString();
}

/** A channel config as the API may show it. */
export function redactConfig(type: ChannelType, config: unknown): unknown {
  const copy = structuredClone(config);
  for (const field of CHANNEL_SECRETS[type]?.fields ?? []) {
    const value = read(copy, field.path);
    if (value === undefined || value === null || value === '') continue;
    write(copy, field.path, redactValue(field, value));
  }
  return copy;
}

/** A channel as the API may show it. Every response that carries a channel config goes through here. */
export function redactChannel(channel: NotificationChannel): NotificationChannel {
  return { ...channel, config: redactConfig(channel.type, channel.config) as ChannelConfig };
}

/**
 * Put saved secrets back into a config sent for saving. A secret field whose
 * value equals the masked form of the saved one is replaced by the saved value
 * (a webhook password or token only if the authentication type is the same,
 * any token or password only if the destination URL is unchanged). A field
 * still holding the mask with nothing to restore is an error, so the
 * placeholder is never saved as the secret. Pass `saved` as null for a new
 * channel.
 */
export function restoreSecrets(
  type:     ChannelType,
  incoming: unknown,
  saved:    unknown,
): { config: unknown } | { error: string } {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return { config: incoming };
  const secrets = CHANNEL_SECRETS[type];
  if (!secrets) return { config: incoming };

  const config = structuredClone(incoming) as Record<string, unknown>;
  for (const field of secrets.fields) {
    const value = read(config, field.path);
    if (typeof value !== 'string') continue;

    // A credential the chosen authentication type does not use is never sent,
    // so it is not kept either (it may be left over from the masked config).
    if (field.authType && read(config, ['auth', 'type']) !== field.authType) {
      remove(config, field.path);
      continue;
    }

    const savedValue = read(saved, field.path);
    const sameAuth   = field.path[0] !== 'auth' || read(config, ['auth', 'type']) === read(saved, ['auth', 'type']);
    const sameTarget = field.kind === 'url' ||
      sameUrl(read(config, [secrets.destination]), read(saved, [secrets.destination]));
    const keepable   = sameAuth && typeof savedValue === 'string' && savedValue !== '';

    if (keepable && sameTarget && value === redactValue(field, savedValue)) {
      write(config, field.path, savedValue);
      continue;
    }
    if (field.kind === 'url' && value.includes(SECRET_MASK)) {
      return {
        error: `Paste the full ${field.label}: ${SECRET_MASK} stands for the hidden part of the saved URL ` +
               'and only keeps it while the rest of the URL is unchanged.',
      };
    }
    if (field.kind === 'plain' && value === SECRET_MASK) {
      return {
        error: keepable
          ? `Enter the ${field.label} again: the saved one is only kept while the channel sends to the same URL.`
          : `Enter the ${field.label}: there is no saved ${field.label} for ${SECRET_MASK} to keep.`,
      };
    }
  }
  return { config };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function redactValue(field: SecretField, value: unknown): string {
  return field.kind === 'url' && typeof value === 'string' ? redactSecretUrl(value) : SECRET_MASK;
}

/** Same URL after normalisation, so "https://ntfy.sh" and "https://ntfy.sh/" match. */
function sameUrl(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return normaliseUrl(a) === normaliseUrl(b);
}

function normaliseUrl(value: string): string {
  try {
    return new URL(value.trim()).toString();
  } catch {
    return value;
  }
}

function read(node: unknown, path: readonly string[]): unknown {
  let current = node;
  for (const key of path) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Only called for a path `read` resolved, so every parent exists. */
function write(node: unknown, path: readonly string[], value: unknown): void {
  parentOf(node, path)[path[path.length - 1]!] = value;
}

/** Only called for a path `read` resolved, so every parent exists. */
function remove(node: unknown, path: readonly string[]): void {
  delete parentOf(node, path)[path[path.length - 1]!];
}

function parentOf(node: unknown, path: readonly string[]): Record<string, unknown> {
  let parent = node as Record<string, unknown>;
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string, unknown>;
  return parent;
}
