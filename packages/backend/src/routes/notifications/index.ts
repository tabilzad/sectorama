import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { getDb } from '../../db/index.js';
import {
  drives,
  notificationChannels,
  notificationSubscriptions,
  driveAlertThresholds,
} from '../../db/schema.js';
import { rowToChannel, rowToSub } from '../../db/mappers.js';
import { createChannel } from '../../services/notifications/channelFactory.js';
import { redactChannel, restoreSecrets } from '../../services/notifications/channelSecrets.js';
import { evaluateAndNotifyNewChannel, getAlertHistory } from '../../services/notifications/notificationService.js';
import {
  idParams, driveIdParams, positiveInt, shortText, alertType, channelType, celsius, nullableCelsius,
} from '../schemas.js';
import type {
  DriveAlertThreshold,
  ChannelType,
  AlertType,
  Alert,
  AlertHistoryEntry,
  NotificationChannel,
} from '@sectorama/shared';

/** Alert families a new channel is subscribed to out of the box: every health signal, no reports. */
const DEFAULT_SUBSCRIPTIONS: AlertType[] = ['smart_error', 'smart_attribute', 'temperature', 'drive_missing', 'benchmark_regression'];

interface IdParams      { id: number }
interface DriveIdParams { driveId: number }

const MAX_URL_LENGTH    = 2048;
const MAX_SECRET_LENGTH = 1024;

/** Topic names ntfy accepts. */
const NTFY_TOPIC = /^[-_A-Za-z0-9]{1,64}$/;

/** True for a well-formed http(s) URL of sane length. */
function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** True for a URL carrying user:password@ (or user@). */
function hasCredentials(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.username !== '' || url.password !== '';
  } catch {
    return false;
  }
}

function isNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/**
 * Validate the type-specific channel config. Kept as code rather than JSON
 * Schema because the PUT route validates against the channel's stored type,
 * which is not part of the request body.
 */
function validateChannelConfig(type: ChannelType, cfg: unknown): string | null {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return 'Config must be an object';
  const obj = cfg as Record<string, unknown>;
  // fetch refuses URLs with user:password@ outright, so such a channel could never
  // deliver, and the error would carry the password into logs and the history.
  for (const field of ['url', 'webhookUrl', 'serverUrl']) {
    if (hasCredentials(obj[field])) {
      return 'Put credentials in the token or authentication fields, not in the URL';
    }
  }
  if (type === 'webhook') {
    if (!isHttpUrl(obj['url'])) return 'Webhook config requires a valid http(s) url';
    const auth = obj['auth'];
    if (!auth || typeof auth !== 'object') return 'Webhook config requires an auth object';
    const authObj  = auth as Record<string, unknown>;
    const authType = authObj['type'];
    if (!['none', 'basic', 'bearer'].includes(String(authType))) {
      return 'auth.type must be none, basic, or bearer';
    }
    if (authType === 'basic') {
      if (!isNonEmptyString(authObj['username'], MAX_SECRET_LENGTH)) return 'Basic auth requires a username';
      if (!isNonEmptyString(authObj['password'], MAX_SECRET_LENGTH)) return 'Basic auth requires a password';
    }
    if (authType === 'bearer') {
      if (!isNonEmptyString(authObj['token'], MAX_SECRET_LENGTH)) return 'Bearer auth requires a token';
    }
  } else if (type === 'slack') {
    if (!isHttpUrl(obj['webhookUrl'])) return 'Slack config requires a valid http(s) webhookUrl';
  } else if (type === 'discord') {
    if (!isHttpUrl(obj['webhookUrl'])) return 'Discord config requires a valid http(s) webhookUrl';
  } else if (type === 'ntfy') {
    if (!isHttpUrl(obj['serverUrl'])) return 'ntfy config requires a valid http(s) serverUrl';
    if (typeof obj['topic'] !== 'string' || !NTFY_TOPIC.test(obj['topic'])) {
      return 'ntfy topic must be 1-64 letters, digits, - or _';
    }
    if (obj['token'] !== undefined && obj['token'] !== '' && !isNonEmptyString(obj['token'], MAX_SECRET_LENGTH)) {
      return 'ntfy token must be a string';
    }
  } else if (type === 'gotify') {
    if (!isHttpUrl(obj['serverUrl'])) return 'Gotify config requires a valid http(s) serverUrl';
    if (!isNonEmptyString(obj['token'], MAX_SECRET_LENGTH)) return 'Gotify config requires an application token';
  }
  return null;
}

/** A stored channel as the API returns it: secrets masked (see channelSecrets.ts). */
function toResponse(row: typeof notificationChannels.$inferSelect): NotificationChannel {
  return redactChannel(rowToChannel(row));
}

export async function notificationRoutes(app: FastifyInstance): Promise<void> {

  // ── Channels ──────────────────────────────────────────────────────────────

  // GET /api/v1/notifications/channels
  app.get('/api/v1/notifications/channels', async (_req, reply) => {
    const db   = getDb();
    const rows = await db.select().from(notificationChannels);
    return reply.send(rows.map(toResponse));
  });

  // POST /api/v1/notifications/channels
  app.post<{ Body: { name: string; type: ChannelType; config: unknown } }>(
    '/api/v1/notifications/channels',
    {
      schema: {
        body: {
          type:       'object',
          required:   ['name', 'type', 'config'],
          properties: {
            name:   shortText,
            type:   channelType,
            config: { type: 'object' },
          },
        },
      },
    },
    async (req, reply) => {
      const { name, type, config: cfg } = req.body;

      // Nothing is saved yet, so a masked value (copied from another channel) has nothing to keep.
      const masked = restoreSecrets(type, cfg, null);
      if ('error' in masked) {
        return reply.status(400).send({ error: masked.error });
      }

      const configError = validateChannelConfig(type, cfg);
      if (configError) {
        return reply.status(400).send({ error: configError });
      }

      const db  = getDb();
      const now = new Date().toISOString();

      const result = await db.insert(notificationChannels).values({
        name,
        type,
        config:    JSON.stringify(cfg),
        enabled:   true,
        createdAt: now,
      });

      const newId = Number(result.lastInsertRowid);

      // Auto-subscribe to the health alert families so the channel is ready out of the box
      await db.insert(notificationSubscriptions).values(
        DEFAULT_SUBSCRIPTIONS.map(alertType => ({ channelId: newId, alertType })),
      );

      const row = await db.query.notificationChannels.findFirst({
        where: eq(notificationChannels.id, newId),
      });

      // Fire an immediate catch-up evaluation so drives already in a bad state
      // trigger an alert right away — no need to wait for the next SMART poll.
      evaluateAndNotifyNewChannel(newId).catch(err =>
        console.error('[notifications] Initial channel evaluation failed:', err),
      );

      return reply.status(201).send(toResponse(row!));
    },
  );

  // PUT /api/v1/notifications/channels/:id
  app.put<{
    Params: IdParams;
    Body:   { name?: string; type?: ChannelType; config?: unknown; enabled?: boolean };
  }>(
    '/api/v1/notifications/channels/:id',
    {
      schema: {
        params: idParams,
        body:   {
          type:       'object',
          properties: {
            name:    shortText,
            // Accepted only when it matches: a channel's type cannot change.
            type:    channelType,
            config:  { type: 'object' },
            enabled: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const id = req.params.id;
      const db = getDb();

      const existing = await db.query.notificationChannels.findFirst({
        where: eq(notificationChannels.id, id),
      });
      if (!existing) return reply.status(404).send({ error: 'Channel not found' });

      // Slack and Discord share a config shape, so a changed type would otherwise
      // pass validation and be saved under the old type, and every delivery fail.
      if (req.body.type !== undefined && req.body.type !== existing.type) {
        return reply.status(400).send({
          error: `This is a ${existing.type} channel; a channel's type cannot be changed. Add a new channel instead.`,
        });
      }

      // The form sends back the masked config it was shown; secrets left as
      // they were shown keep their saved values.
      let config = req.body.config;
      if (config !== undefined) {
        const restored = restoreSecrets(existing.type as ChannelType, config, JSON.parse(existing.config));
        if ('error' in restored) {
          return reply.status(400).send({ error: restored.error });
        }
        config = restored.config;

        const configError = validateChannelConfig(existing.type as ChannelType, config);
        if (configError) {
          return reply.status(400).send({ error: configError });
        }
      }

      const updates: Partial<typeof notificationChannels.$inferInsert> = {};
      if (req.body.name    !== undefined) updates.name    = req.body.name;
      if (config           !== undefined) updates.config  = JSON.stringify(config);
      if (req.body.enabled !== undefined) updates.enabled = req.body.enabled;

      if (Object.keys(updates).length > 0) {
        await db.update(notificationChannels).set(updates).where(eq(notificationChannels.id, id));
      }
      const updated = await db.query.notificationChannels.findFirst({
        where: eq(notificationChannels.id, id),
      });
      return reply.send(toResponse(updated!));
    },
  );

  // DELETE /api/v1/notifications/channels/:id
  app.delete<{ Params: IdParams }>(
    '/api/v1/notifications/channels/:id',
    { schema: { params: idParams } },
    async (req, reply) => {
      const db = getDb();
      await db.delete(notificationChannels).where(eq(notificationChannels.id, req.params.id));
      return reply.status(204).send();
    },
  );

  // POST /api/v1/notifications/channels/:id/test
  app.post<{ Params: IdParams }>(
    '/api/v1/notifications/channels/:id/test',
    { schema: { params: idParams } },
    async (req, reply) => {
      const db  = getDb();
      const row = await db.query.notificationChannels.findFirst({
        where: eq(notificationChannels.id, req.params.id),
      });
      if (!row) return reply.status(404).send({ error: 'Channel not found' });

      const sampleAlert: Alert = {
        type:        'smart_error',
        driveId:     0,
        driveSerial: 'TEST-SERIAL-00000',
        driveModel:  'Test Drive (Sample Alert)',
        message:     'This is a test notification from Sectorama. If you see this, the channel is configured correctly.',
        timestamp:   new Date().toISOString(),
        test:        true,
      };

      try {
        const channel = createChannel(row.type as ChannelType, JSON.parse(row.config));
        await channel.send(sampleAlert);
        return reply.send({ ok: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.status(502).send({ error: `Delivery failed: ${message}` });
      }
    },
  );

  // ── History ───────────────────────────────────────────────────────────────

  // GET /api/v1/notifications/history[?limit=50] — recent alerts with delivery state per channel
  app.get<{ Querystring: { limit: number }; Reply: AlertHistoryEntry[] }>(
    '/api/v1/notifications/history',
    {
      schema: {
        querystring: {
          type:       'object',
          properties: { limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 } },
        },
      },
    },
    async (req, reply) => {
      return reply.send(await getAlertHistory(req.query.limit));
    },
  );

  // ── Subscriptions ─────────────────────────────────────────────────────────

  // GET /api/v1/notifications/subscriptions[?channelId=]
  app.get<{ Querystring: { channelId?: number } }>(
    '/api/v1/notifications/subscriptions',
    { schema: { querystring: { type: 'object', properties: { channelId: positiveInt } } } },
    async (req, reply) => {
      const db = getDb();
      if (req.query.channelId !== undefined) {
        const rows = await db
          .select()
          .from(notificationSubscriptions)
          .where(eq(notificationSubscriptions.channelId, req.query.channelId));
        return reply.send(rows.map(rowToSub));
      }
      const rows = await db.select().from(notificationSubscriptions);
      return reply.send(rows.map(rowToSub));
    },
  );

  // POST /api/v1/notifications/subscriptions
  app.post<{ Body: { channelId: number; alertType: AlertType } }>(
    '/api/v1/notifications/subscriptions',
    {
      schema: {
        body: {
          type:       'object',
          required:   ['channelId', 'alertType'],
          properties: { channelId: positiveInt, alertType },
        },
      },
    },
    async (req, reply) => {
      const { channelId, alertType } = req.body;
      const db = getDb();

      const channel = await db.query.notificationChannels.findFirst({
        where:   eq(notificationChannels.id, channelId),
        columns: { id: true },
      });
      if (!channel) return reply.status(404).send({ error: 'Channel not found' });

      const duplicate = await db.query.notificationSubscriptions.findFirst({
        where: and(
          eq(notificationSubscriptions.channelId, channelId),
          eq(notificationSubscriptions.alertType, alertType),
        ),
      });
      if (duplicate) return reply.status(409).send({ error: 'Channel is already subscribed to this alert type' });

      const result = await db.insert(notificationSubscriptions).values({ channelId, alertType });
      const newId  = Number(result.lastInsertRowid);
      const row    = await db.query.notificationSubscriptions.findFirst({
        where: eq(notificationSubscriptions.id, newId),
      });

      // Immediately alert for drives already in this condition so the channel
      // doesn't have to wait until the next SMART poll to see its first alert.
      evaluateAndNotifyNewChannel(channelId, [alertType]).catch(err =>
        console.error('[notifications] Initial subscription evaluation failed:', err),
      );

      return reply.status(201).send(rowToSub(row!));
    },
  );

  // DELETE /api/v1/notifications/subscriptions/:id
  app.delete<{ Params: IdParams }>(
    '/api/v1/notifications/subscriptions/:id',
    { schema: { params: idParams } },
    async (req, reply) => {
      const db = getDb();
      await db.delete(notificationSubscriptions).where(eq(notificationSubscriptions.id, req.params.id));
      return reply.status(204).send();
    },
  );

  // ── Drive alert thresholds ────────────────────────────────────────────────

  // GET /api/v1/notifications/thresholds
  app.get('/api/v1/notifications/thresholds', async (_req, reply) => {
    const db   = getDb();
    const rows = await db.select().from(driveAlertThresholds);
    const result: DriveAlertThreshold[] = rows.map(r => ({
      driveId:                     r.driveId,
      temperatureThresholdCelsius: r.temperatureThresholdCelsius,
      tempNormalCelsius:           r.tempNormalCelsius  ?? null,
      tempWarmCelsius:             r.tempWarmCelsius    ?? null,
      tempTooHotCelsius:           r.tempTooHotCelsius  ?? null,
    }));
    return reply.send(result);
  });

  // PUT /api/v1/notifications/thresholds/:driveId
  app.put<{
    Params: DriveIdParams;
    Body: {
      temperatureThresholdCelsius: number;
      tempNormalCelsius?: number | null;
      tempWarmCelsius?:   number | null;
      tempTooHotCelsius?: number | null;
    };
  }>(
    '/api/v1/notifications/thresholds/:driveId',
    {
      schema: {
        params: driveIdParams,
        body:   {
          type:       'object',
          required:   ['temperatureThresholdCelsius'],
          properties: {
            temperatureThresholdCelsius: celsius,
            tempNormalCelsius:           nullableCelsius,
            tempWarmCelsius:             nullableCelsius,
            tempTooHotCelsius:           nullableCelsius,
          },
        },
      },
    },
    async (req, reply) => {
      const driveId = req.params.driveId;
      const {
        temperatureThresholdCelsius,
        tempNormalCelsius  = null,
        tempWarmCelsius    = null,
        tempTooHotCelsius  = null,
      } = req.body;
      const db = getDb();

      const drive = await db.query.drives.findFirst({ where: eq(drives.driveId, driveId), columns: { driveId: true } });
      if (!drive) return reply.status(404).send({ error: 'Drive not found' });

      await db.insert(driveAlertThresholds)
        .values({ driveId, temperatureThresholdCelsius, tempNormalCelsius, tempWarmCelsius, tempTooHotCelsius })
        .onConflictDoUpdate({
          target: driveAlertThresholds.driveId,
          set:    { temperatureThresholdCelsius, tempNormalCelsius, tempWarmCelsius, tempTooHotCelsius },
        });

      const row = await db.query.driveAlertThresholds.findFirst({
        where: eq(driveAlertThresholds.driveId, driveId),
      });
      const result: DriveAlertThreshold = {
        driveId:                     row!.driveId,
        temperatureThresholdCelsius: row!.temperatureThresholdCelsius,
        tempNormalCelsius:           row!.tempNormalCelsius  ?? null,
        tempWarmCelsius:             row!.tempWarmCelsius    ?? null,
        tempTooHotCelsius:           row!.tempTooHotCelsius  ?? null,
      };
      return reply.send(result);
    },
  );

  // DELETE /api/v1/notifications/thresholds/:driveId
  app.delete<{ Params: DriveIdParams }>(
    '/api/v1/notifications/thresholds/:driveId',
    { schema: { params: driveIdParams } },
    async (req, reply) => {
      const db = getDb();
      await db.delete(driveAlertThresholds).where(eq(driveAlertThresholds.driveId, req.params.driveId));
      return reply.status(204).send();
    },
  );
}
