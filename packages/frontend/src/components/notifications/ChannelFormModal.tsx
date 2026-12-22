import { useState, type ReactNode } from 'react';
import { FormInput } from '../ui/FormInput';
import { FormSelect } from '../ui/FormSelect';
import { SECRET_MASK } from '@sectorama/shared';
import type {
  NotificationChannel, ChannelType, WebhookChannelConfig, SlackChannelConfig,
  DiscordChannelConfig, NtfyChannelConfig, GotifyChannelConfig,
} from '@sectorama/shared';

interface Props {
  initial?: NotificationChannel;
  onSave:   (data: { name: string; type: ChannelType; config: unknown }) => Promise<void>;
  onCancel: () => void;
}

type AuthType = 'none' | 'basic' | 'bearer';

/** Button order and labels; the services most Unraid users already run come first. */
const TYPES: Array<{ type: ChannelType; label: string; namePlaceholder: string }> = [
  { type: 'discord', label: 'Discord', namePlaceholder: 'e.g. #nas-alerts' },
  { type: 'ntfy',    label: 'ntfy',    namePlaceholder: 'e.g. My phone' },
  { type: 'gotify',  label: 'Gotify',  namePlaceholder: 'e.g. Gotify' },
  { type: 'slack',   label: 'Slack',   namePlaceholder: 'e.g. My Slack' },
  { type: 'webhook', label: 'Webhook', namePlaceholder: 'e.g. Home Assistant' },
];

/** Inline (non-modal) form for creating or editing a notification channel. */
export default function ChannelForm({ initial, onSave, onCancel }: Props) {
  const [name, setName]     = useState(initial?.name ?? '');
  const [type, setType]     = useState<ChannelType>(initial?.type ?? 'discord');
  const [saving, setSaving] = useState(false);
  const [error, setError]   = useState<string | null>(null);

  // When editing, saved secrets arrive masked (SECRET_MASK) and are sent back
  // as they are; the server keeps the saved value for any it gets back unchanged.
  const initialOf = <T,>(t: ChannelType): T | null => (initial?.type === t ? (initial.config as T) : null);

  // Webhook fields
  const initWebhook = initialOf<WebhookChannelConfig>('webhook');
  const [webhookUrl, setWebhookUrl]   = useState(initWebhook?.url ?? '');
  const [authType, setAuthType]       = useState<AuthType>(initWebhook?.auth.type ?? 'none');
  const [username, setUsername]       = useState(initWebhook?.auth.type === 'basic' ? initWebhook.auth.username : '');
  const [password, setPassword]       = useState(initWebhook?.auth.type === 'basic' ? initWebhook.auth.password : '');
  const [bearerToken, setBearerToken] = useState(initWebhook?.auth.type === 'bearer' ? initWebhook.auth.token : '');

  // Slack and Discord: a single webhook URL each
  const [slackUrl, setSlackUrl]     = useState(initialOf<SlackChannelConfig>('slack')?.webhookUrl ?? '');
  const [discordUrl, setDiscordUrl] = useState(initialOf<DiscordChannelConfig>('discord')?.webhookUrl ?? '');

  // ntfy
  const initNtfy = initialOf<NtfyChannelConfig>('ntfy');
  const [ntfyServer, setNtfyServer] = useState(initNtfy?.serverUrl ?? 'https://ntfy.sh');
  const [ntfyTopic, setNtfyTopic]   = useState(initNtfy?.topic ?? '');
  const [ntfyToken, setNtfyToken]   = useState(initNtfy?.token ?? '');

  // Gotify
  const initGotify = initialOf<GotifyChannelConfig>('gotify');
  const [gotifyServer, setGotifyServer] = useState(initGotify?.serverUrl ?? '');
  const [gotifyToken, setGotifyToken]   = useState(initGotify?.token ?? '');

  function buildConfig(): unknown {
    switch (type) {
      case 'webhook': {
        let auth: WebhookChannelConfig['auth'];
        if (authType === 'basic')       auth = { type: 'basic', username, password };
        else if (authType === 'bearer') auth = { type: 'bearer', token: bearerToken };
        else                            auth = { type: 'none' };
        return { url: webhookUrl, auth } satisfies WebhookChannelConfig;
      }
      case 'slack':   return { webhookUrl: slackUrl } satisfies SlackChannelConfig;
      case 'discord': return { webhookUrl: discordUrl } satisfies DiscordChannelConfig;
      case 'ntfy':
        return {
          serverUrl: ntfyServer.trim(),
          topic:     ntfyTopic.trim(),
          ...(ntfyToken.trim() ? { token: ntfyToken.trim() } : {}),
        } satisfies NtfyChannelConfig;
      case 'gotify':  return { serverUrl: gotifyServer.trim(), token: gotifyToken.trim() } satisfies GotifyChannelConfig;
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await onSave({ name, type, config: buildConfig() });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card border-accent/30 bg-surface-100">
      {/* Header */}
      <div className="flex items-center justify-between mb-5">
        <h3 className="text-sm font-semibold text-white">
          {initial ? 'Edit Channel' : 'New Channel'}
        </h3>
        <button
          type="button"
          onClick={onCancel}
          className="text-gray-500 hover:text-gray-300 transition-colors"
          aria-label="Cancel"
        >
          <svg className="w-4 h-4" viewBox="0 0 20 20" fill="currentColor">
            <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
          </svg>
        </button>
      </div>

      <form onSubmit={handleSubmit}>
        <div className="grid sm:grid-cols-2 gap-x-6 gap-y-4">

          {/* Type selector — full width, five services */}
          <div className="sm:col-span-2">
            <label className="block text-xs text-gray-500 mb-1">Type</label>
            <div className="grid grid-cols-3 sm:grid-cols-5 gap-2" role="radiogroup" aria-label="Channel type">
              {TYPES.map(t => (
                <button
                  key={t.type}
                  type="button"
                  role="radio"
                  aria-checked={type === t.type}
                  // An existing channel keeps its type: the server stores the config
                  // under the original type, so switching would break delivery.
                  // The hint below the buttons explains why; a title here would replace
                  // the service's name for screen readers.
                  disabled={!!initial && t.type !== initial.type}
                  onClick={() => setType(t.type)}
                  className={`py-2 rounded-lg text-sm font-medium border transition-colors ${
                    type === t.type
                      ? 'border-accent bg-accent/10 text-white'
                      : 'border-surface-300 text-gray-500 hover:text-gray-300'
                  } disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:text-gray-500`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            {initial && (
              <p className="text-xs text-gray-500 mt-1.5">
                A channel's type can't be changed. To use another service, add a new channel.
              </p>
            )}
          </div>

          {/* Name */}
          <div className="sm:col-span-2">
            <FormInput
              label="Name"
              required
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder={TYPES.find(t => t.type === type)?.namePlaceholder}
            />
          </div>

          {/* ── Discord ── */}
          {type === 'discord' && (
            <Wide>
              <FormInput
                label="Discord Webhook URL"
                required
                type="url"
                value={discordUrl}
                onChange={e => setDiscordUrl(e.target.value)}
                placeholder="https://discord.com/api/webhooks/…"
                extraClassName="font-mono"
              />
              <MaskedUrlHint value={discordUrl} />
              <Hint>In Discord: Server Settings → Integrations → Webhooks → New Webhook → Copy Webhook URL.</Hint>
            </Wide>
          )}

          {/* ── ntfy ── */}
          {type === 'ntfy' && (
            <>
              <FormInput
                label="Server URL"
                required
                type="url"
                value={ntfyServer}
                onChange={e => setNtfyServer(e.target.value)}
                placeholder="https://ntfy.sh"
                extraClassName="font-mono"
              />
              <FormInput
                label="Topic"
                required
                value={ntfyTopic}
                onChange={e => setNtfyTopic(e.target.value)}
                placeholder="e.g. nas-alerts-7f3k9q"
                // The hyphen is escaped: browsers compile pattern with the v flag,
                // which rejects an unescaped "-" in a class and drops the check.
                pattern="[A-Za-z0-9_\-]{1,64}"
                title="1-64 letters, digits, - or _"
                extraClassName="font-mono"
              />
              <Wide>
                <SecretInput
                  label="Access token (optional)"
                  value={ntfyToken}
                  onChange={setNtfyToken}
                  placeholder="tk_…"
                  noun="token"
                  destination="server URL"
                  moved={!sameUrl(ntfyServer, initNtfy?.serverUrl)}
                  keptNote=" Clear the field to remove it."
                />
                <Hint>
                  Subscribe to the same topic in the ntfy app. Topics on ntfy.sh are public, so pick a name
                  that is hard to guess. The token is only needed for protected topics or a server that requires login.
                </Hint>
              </Wide>
            </>
          )}

          {/* ── Gotify ── */}
          {type === 'gotify' && (
            <>
              <FormInput
                label="Server URL"
                required
                type="url"
                value={gotifyServer}
                onChange={e => setGotifyServer(e.target.value)}
                placeholder="https://gotify.example.com"
                extraClassName="font-mono"
              />
              <SecretInput
                label="Application token"
                required
                value={gotifyToken}
                onChange={setGotifyToken}
                placeholder="A1b2C3d4…"
                noun="token"
                destination="server URL"
                moved={!sameUrl(gotifyServer, initGotify?.serverUrl)}
              />
              <Wide>
                <Hint>In Gotify: Apps → Create Application, then copy its token. Critical alerts arrive at a priority that pops up on your phone.</Hint>
              </Wide>
            </>
          )}

          {/* ── Slack ── */}
          {type === 'slack' && (
            <Wide>
              <FormInput
                label="Slack Webhook URL"
                required
                type="url"
                value={slackUrl}
                onChange={e => setSlackUrl(e.target.value)}
                placeholder="https://hooks.slack.com/services/…"
                extraClassName="font-mono"
              />
              <MaskedUrlHint value={slackUrl} />
            </Wide>
          )}

          {/* ── Webhook ── */}
          {type === 'webhook' && (
            <>
              <Wide>
                <FormInput
                  label="URL"
                  required
                  type="url"
                  value={webhookUrl}
                  onChange={e => setWebhookUrl(e.target.value)}
                  placeholder="https://example.com/webhook"
                  extraClassName="font-mono"
                />
                <MaskedUrlHint value={webhookUrl} />
                <Hint>Receives each alert as JSON, for Home Assistant, n8n or your own scripts.</Hint>
              </Wide>

              <FormSelect
                label="Authentication"
                value={authType}
                onChange={e => setAuthType(e.target.value as AuthType)}
              >
                <option value="none">None</option>
                <option value="basic">Basic (username / password)</option>
                <option value="bearer">Bearer token</option>
              </FormSelect>

              {authType === 'basic' && (
                <>
                  <FormInput label="Username" required value={username} onChange={e => setUsername(e.target.value)} />
                  <SecretInput
                    label="Password"
                    required
                    value={password}
                    onChange={setPassword}
                    noun="password"
                    destination="URL"
                    moved={!sameUrl(webhookUrl, initWebhook?.url)}
                  />
                </>
              )}

              {authType === 'bearer' && (
                <SecretInput
                  label="Token"
                  required
                  value={bearerToken}
                  onChange={setBearerToken}
                  placeholder="Bearer token"
                  noun="token"
                  destination="URL"
                  moved={!sameUrl(webhookUrl, initWebhook?.url)}
                />
              )}
            </>
          )}
        </div>

        {error && <p className="text-xs text-danger mt-3">{error}</p>}

        <div className="flex justify-end gap-2 mt-5">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 text-sm text-gray-400 hover:text-gray-200 transition-colors"
          >
            Cancel
          </button>
          <button type="submit" disabled={saving} className="btn-primary disabled:opacity-50">
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}

function Wide({ children }: { children: ReactNode }) {
  return <div className="sm:col-span-2 space-y-1.5">{children}</div>;
}

function Hint({ children }: { children: ReactNode }) {
  return <p className="text-xs text-gray-500">{children}</p>;
}

/** Under a Slack, Discord or webhook URL whose secret part came back masked. */
function MaskedUrlHint({ value }: { value: string }) {
  if (!value.includes(SECRET_MASK)) return null;
  return <Hint>The secret part of the saved URL is hidden as {SECRET_MASK}. Pasting a full URL replaces it.</Hint>;
}

interface SecretInputProps {
  label:        string;
  value:        string;
  onChange:     (value: string) => void;
  required?:    boolean;
  placeholder?: string;
  /** What the hint calls the secret: "token" or "password". */
  noun:         string;
  /** What the hint calls the field deliveries are sent to. */
  destination:  string;
  /** The destination was edited: the server keeps a saved secret only while it is unchanged. */
  moved:        boolean;
  /** Appended to the hint while the saved value is kept. */
  keptNote?:    string;
}

/** A token or password field. When editing, it holds the masked saved value, which keeps the secret if left alone. */
function SecretInput({ label, value, onChange, required, placeholder, noun, destination, moved, keptNote = '' }: SecretInputProps) {
  const saved = value === SECRET_MASK;
  return (
    <div className="space-y-1.5">
      <FormInput
        label={label}
        required={required}
        type="password"
        // Not a sign-in password: keeps password managers from saving it or filling it in.
        autoComplete="new-password"
        value={value}
        onChange={e => onChange(e.target.value)}
        // Selected on focus, so typing a new value replaces the placeholder in one go.
        onFocus={e => { if (saved) e.target.select(); }}
        placeholder={placeholder}
        extraClassName="font-mono"
      />
      {saved && (moved
        ? <p className="text-xs text-warn">Enter the {noun} again: the saved one is only kept while the {destination} is unchanged.</p>
        : <Hint>The saved {noun} is kept unless a new one is entered.{keptNote}</Hint>)}
    </div>
  );
}

/**
 * Whether a destination URL still matches the saved one, compared after
 * normalisation as the server does (channelSecrets.ts), so an added trailing
 * slash does not count as a change.
 */
function sameUrl(value: string, saved: string | undefined): boolean {
  if (saved === undefined) return false;
  const normalise = (v: string) => {
    try {
      return new URL(v.trim()).toString();
    } catch {
      return v.trim();
    }
  };
  return normalise(value) === normalise(saved);
}
