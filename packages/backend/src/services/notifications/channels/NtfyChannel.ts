import type { Alert, BenchmarkCompletePayload, NtfyChannelConfig } from '@sectorama/shared';
import type { INotificationChannel } from '../types.js';
import {
  baseUrl, detailLines, postJson, presentAlert, presentBenchmark, type Presented, type Severity,
} from '../alertPresentation.js';

/**
 * ntfy priority (1 min … 5 max). 5 breaks through Do Not Disturb on phones;
 * reports use 2 so they arrive without a sound.
 */
const PRIORITY: Record<Severity, number> = { critical: 5, warning: 4, ok: 3, info: 2 };

/** ntfy turns tags that are emoji short codes into the notification's icon. */
const TAG: Record<Severity, string> = {
  critical: 'rotating_light',
  warning:  'warning',
  ok:       'white_check_mark',
  info:     'information_source',
};

/**
 * Publishes to an ntfy topic using JSON publishing (a POST to the server root
 * naming the topic), which carries non-ASCII text safely, unlike headers.
 */
export class NtfyChannel implements INotificationChannel {
  constructor(private readonly cfg: NtfyChannelConfig) {}

  send(alert: Alert): Promise<void> {
    return this.post(presentAlert(alert));
  }

  sendBenchmarkReport(payload: BenchmarkCompletePayload): Promise<void> {
    return this.post(presentBenchmark(payload));
  }

  private post(p: Presented): Promise<void> {
    const headers: Record<string, string> = {};
    if (this.cfg.token) headers['Authorization'] = `Bearer ${this.cfg.token}`;
    return postJson(baseUrl(this.cfg.serverUrl), {
      topic:    this.cfg.topic,
      title:    p.title,
      message:  `${p.summary}\n\n${detailLines(p)}`,
      priority: PRIORITY[p.severity],
      tags:     [TAG[p.severity], 'sectorama'],
    }, 'ntfy', headers);
  }
}
