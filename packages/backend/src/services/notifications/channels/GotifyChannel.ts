import type { Alert, BenchmarkCompletePayload, GotifyChannelConfig } from '@sectorama/shared';
import type { INotificationChannel } from '../types.js';
import { baseUrl, postJson, presentAlert, presentBenchmark, type Presented, type Severity } from '../alertPresentation.js';

/**
 * Gotify priority (0 … 10). The Android app pops up 8 and above, plays a
 * sound from 4, and stays silent below that, so reports arrive quietly.
 */
const PRIORITY: Record<Severity, number> = { critical: 8, warning: 5, ok: 4, info: 2 };

/** Posts to a Gotify server's message API with an application token. */
export class GotifyChannel implements INotificationChannel {
  constructor(private readonly cfg: GotifyChannelConfig) {}

  send(alert: Alert): Promise<void> {
    return this.post(presentAlert(alert));
  }

  sendBenchmarkReport(payload: BenchmarkCompletePayload): Promise<void> {
    return this.post(presentBenchmark(payload));
  }

  private post(p: Presented): Promise<void> {
    const details = p.details.map(d => `**${d.label}:** ${d.value}`).join('  \n');
    return postJson(`${baseUrl(this.cfg.serverUrl)}/message`, {
      title:    `${p.emoji} ${p.title}`,
      message:  `${p.summary}\n\n${details}`,
      priority: PRIORITY[p.severity],
      extras:   { 'client::display': { contentType: 'text/markdown' } },
    }, 'Gotify', { 'X-Gotify-Key': this.cfg.token });
  }
}
