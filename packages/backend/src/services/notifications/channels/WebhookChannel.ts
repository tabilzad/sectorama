import type { Alert, BenchmarkCompletePayload, WebhookChannelConfig } from '@sectorama/shared';
import type { INotificationChannel } from '../types.js';
import { postJson } from '../alertPresentation.js';

export class WebhookChannel implements INotificationChannel {
  constructor(private readonly cfg: WebhookChannelConfig) {}

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.auth.type === 'basic') {
      const encoded = Buffer.from(`${this.cfg.auth.username}:${this.cfg.auth.password}`).toString('base64');
      headers['Authorization'] = `Basic ${encoded}`;
    } else if (this.cfg.auth.type === 'bearer') {
      headers['Authorization'] = `Bearer ${this.cfg.auth.token}`;
    }
    return headers;
  }

  // The payload is the alert or report object itself, unchanged, for receivers that parse it.
  send(alert: Alert): Promise<void> {
    return postJson(this.cfg.url, alert, 'Webhook', this.buildHeaders(), { secretUrl: true });
  }

  sendBenchmarkReport(payload: BenchmarkCompletePayload): Promise<void> {
    return postJson(this.cfg.url, payload, 'Webhook', this.buildHeaders(), { secretUrl: true });
  }
}
