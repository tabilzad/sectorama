import type { Alert, BenchmarkCompletePayload, SlackChannelConfig } from '@sectorama/shared';
import type { INotificationChannel } from '../types.js';
import { postJson, presentAlert, presentBenchmark, type Presented } from '../alertPresentation.js';

/** Posts to a Slack incoming webhook as Block Kit blocks. */
export class SlackChannel implements INotificationChannel {
  constructor(private readonly cfg: SlackChannelConfig) {}

  send(alert: Alert): Promise<void> {
    return this.post(presentAlert(alert), `Timestamp: ${alert.timestamp}`);
  }

  sendBenchmarkReport(payload: BenchmarkCompletePayload): Promise<void> {
    return this.post(presentBenchmark(payload), `Timestamp: ${payload.timestamp}`);
  }

  private post(p: Presented, context: string): Promise<void> {
    return postJson(this.cfg.webhookUrl, {
      // Shown in the phone notification and wherever blocks cannot be rendered.
      text: `${p.emoji} ${p.title}: ${p.summary}`,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: `${p.emoji} ${p.title}`, emoji: true } },
        { type: 'section', text: { type: 'mrkdwn', text: p.summary } },
        {
          type:   'section',
          // Slack allows at most ten fields per section.
          fields: p.details.slice(0, 10).map(d => ({ type: 'mrkdwn', text: `*${d.label}:*\n${d.value}` })),
        },
        { type: 'context', elements: [{ type: 'mrkdwn', text: context }] },
      ],
    }, 'Slack webhook', {}, { secretUrl: true });
  }
}
