import type {
  ChannelType, WebhookChannelConfig, SlackChannelConfig, DiscordChannelConfig, NtfyChannelConfig, GotifyChannelConfig,
} from '@sectorama/shared';
import type { INotificationChannel } from './types.js';
import { WebhookChannel } from './channels/WebhookChannel.js';
import { SlackChannel } from './channels/SlackChannel.js';
import { DiscordChannel } from './channels/DiscordChannel.js';
import { NtfyChannel } from './channels/NtfyChannel.js';
import { GotifyChannel } from './channels/GotifyChannel.js';

export function createChannel(type: ChannelType, config: unknown): INotificationChannel {
  switch (type) {
    case 'webhook': return new WebhookChannel(config as WebhookChannelConfig);
    case 'slack':   return new SlackChannel(config as SlackChannelConfig);
    case 'discord': return new DiscordChannel(config as DiscordChannelConfig);
    case 'ntfy':    return new NtfyChannel(config as NtfyChannelConfig);
    case 'gotify':  return new GotifyChannel(config as GotifyChannelConfig);
    default:        throw new Error(`Unknown channel type: ${type as string}`);
  }
}
