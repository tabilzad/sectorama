import type { Alert, BenchmarkCompletePayload, DiscordChannelConfig } from '@sectorama/shared';
import type { INotificationChannel } from '../types.js';
import { postJson, presentAlert, presentBenchmark, type Presented, type Severity } from '../alertPresentation.js';

/** Embed accent colour by severity. */
const COLOR: Record<Severity, number> = {
  critical: 0xe74c3c,
  warning:  0xf39c12,
  ok:       0x2ecc71,
  info:     0x3498db,
};

/** Discord rejects embeds over these lengths, so longer text is cut rather than the message lost. */
const MAX_TITLE = 256;
const MAX_DESC  = 4096;
const MAX_FIELD = 1024;

const cut = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** Posts to a Discord channel webhook as one colour-coded embed. */
export class DiscordChannel implements INotificationChannel {
  constructor(private readonly cfg: DiscordChannelConfig) {}

  send(alert: Alert): Promise<void> {
    return this.post(presentAlert(alert), alert.timestamp);
  }

  sendBenchmarkReport(payload: BenchmarkCompletePayload): Promise<void> {
    return this.post(presentBenchmark(payload), payload.timestamp);
  }

  private post(p: Presented, timestamp: string): Promise<void> {
    return postJson(this.cfg.webhookUrl, {
      username: 'Sectorama',
      embeds: [{
        title:       cut(`${p.emoji} ${p.title}`, MAX_TITLE),
        description: cut(p.summary, MAX_DESC),
        color:       COLOR[p.severity],
        fields:      p.details.slice(0, 25).map(d => ({
          name:   cut(d.label, MAX_TITLE),
          value:  cut(d.value || '—', MAX_FIELD),
          inline: true,
        })),
        timestamp,
      }],
    }, 'Discord webhook', {}, { secretUrl: true });
  }
}
