import { createHmac, timingSafeEqual } from 'node:crypto';
import { getDb, schema } from '../../infra/database/client.js';
import { MetaInstagramClient } from '../../infra/instagram/graph-api.client.js';
import { enqueueWebhookEvent } from '../../infra/sqs/queue.client.js';
import { logger } from '../../shared/utils/logger.js';
import { TokenEncryptionService } from '../../shared/utils/token-encryption.js';

export interface ParsedWebhookEvent {
  field: 'comments' | 'live_comments' | 'messages';
  instagramUserId: string;
  commentId: string; // For messages, this is message.mid
  text: string;
  commenterId: string | null;
  commenterUsername: string | null;
  mediaId: string | null;
  mediaProductType: string | null;
  occurredAt: Date | null;
  rawValue: unknown;
}

const SIGNATURE_PREFIX = 'sha256=';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseCommentValue(
  field: string,
  value: unknown,
  entry: Record<string, unknown>
): ParsedWebhookEvent | null {
  if (field !== 'comments' && field !== 'live_comments') return null;
  if (!isRecord(value)) return null;

  const commentId = stringValue(value.id);
  const text = stringValue(value.text);
  const instagramUserId = stringValue(value.recipient_id) ?? stringValue(entry.id);

  if (!commentId || !text || !instagramUserId) return null;

  const from = isRecord(value.from) ? value.from : undefined;
  const media = isRecord(value.media) ? value.media : undefined;
  const entryTime = typeof entry.time === 'number' ? new Date(entry.time * 1000) : null;

  return {
    field,
    instagramUserId,
    commentId,
    text,
    commenterId: stringValue(value.sender_id) ?? stringValue(from?.id),
    commenterUsername: stringValue(from?.username),
    mediaId: stringValue(media?.id),
    mediaProductType: stringValue(media?.media_product_type),
    occurredAt: entryTime && !Number.isNaN(entryTime.getTime()) ? entryTime : null,
    rawValue: value,
  };
}

function parseMessageValue(
  messaging: Record<string, unknown>,
  entry: Record<string, unknown>
): ParsedWebhookEvent | null {
  const message = isRecord(messaging.message) ? messaging.message : null;
  if (!message || message.is_echo === true) return null;

  const commentId = stringValue(message.mid);
  if (!commentId) return null;

  const recipient = isRecord(messaging.recipient) ? messaging.recipient : null;
  const instagramUserId = stringValue(recipient?.id) ?? stringValue(entry.id);
  if (!instagramUserId) return null;

  const sender = isRecord(messaging.sender) ? messaging.sender : null;
  const commenterId = stringValue(sender?.id);

  let mediaId: string | null = null;
  if (isRecord(message.reply_to) && isRecord(message.reply_to.story)) {
    mediaId = stringValue(message.reply_to.story.id);
  } else if (isRecord(message.story_mention)) {
    mediaId = stringValue(message.story_mention.id);
  }

  const text = stringValue(message.text) ?? '';
  const timestamp = typeof messaging.timestamp === 'number' ? new Date(messaging.timestamp) : null;

  return {
    field: 'messages',
    instagramUserId,
    commentId,
    text,
    commenterId,
    commenterUsername: null,
    mediaId,
    mediaProductType: mediaId ? 'STORY' : null,
    occurredAt: timestamp && !Number.isNaN(timestamp.getTime()) ? timestamp : null,
    rawValue: messaging,
  };
}

function parseEntry(entry: unknown): ParsedWebhookEvent[] {
  if (!isRecord(entry)) return [];

  const events: ParsedWebhookEvent[] = [];

  if (typeof entry.field === 'string') {
    const ev = parseCommentValue(entry.field, entry.value, entry);
    if (ev) events.push(ev);
  }

  if (Array.isArray(entry.changes)) {
    for (const change of entry.changes) {
      if (!isRecord(change) || typeof change.field !== 'string') continue;
      const ev = parseCommentValue(change.field, change.value, entry);
      if (ev) events.push(ev);
    }
  }

  if (Array.isArray(entry.messaging)) {
    for (const msg of entry.messaging) {
      if (!isRecord(msg)) continue;
      const ev = parseMessageValue(msg, entry);
      if (ev) events.push(ev);
    }
  }

  return events;
}

export function parseInstagramWebhookEvents(payload: unknown): ParsedWebhookEvent[] {
  if (!isRecord(payload) || payload.object !== 'instagram' || !Array.isArray(payload.entry)) {
    return [];
  }
  return payload.entry.flatMap((entry) => parseEntry(entry));
}

export class WebhookService {
  static verifySignature(rawBody: string, signatureHeader?: string): boolean {
    const secrets = [
      process.env.META_WEBHOOK_APP_SECRET,
      process.env.META_INSTAGRAM_APP_SECRET,
      process.env.META_APP_SECRET,
    ]
      .map((s) => s?.trim())
      .filter((s): s is string => Boolean(s));

    if (secrets.length === 0) {
      const isProd = process.env.NODE_ENV === 'production' || process.env.STAGE === 'prod';
      if (isProd) {
        logger.error('No Meta webhook app secret configured in production');
        return false;
      }
      logger.warn('No Meta webhook app secret configured; bypassing signature verification in non-prod');
      return true;
    }

    if (!signatureHeader || !signatureHeader.startsWith(SIGNATURE_PREFIX)) {
      return false;
    }

    const providedHex = signatureHeader.slice(SIGNATURE_PREFIX.length);
    if (!/^[a-f\d]{64}$/i.test(providedHex)) {
      return false;
    }

    const provided = Buffer.from(providedHex, 'hex');
    const rawBuffer = Buffer.from(rawBody, 'utf8');

    return secrets.some((secret) => {
      const expected = createHmac('sha256', secret).update(rawBuffer).digest();
      return provided.length === expected.length && timingSafeEqual(provided, expected);
    });
  }

  private static async resolveInstagramAccount(event: ParsedWebhookEvent) {
    const db = getDb();
    const directAccount = await db.query.instagramAccounts.findFirst({
      where: (fields, { eq }) => eq(fields.instagramUserId, event.instagramUserId),
    });

    if (directAccount || !event.mediaId) {
      return directAccount ?? null;
    }

    const encryptionKey = process.env.ENCRYPTION_KEY;
    if (!encryptionKey) return null;

    const encryption = new TokenEncryptionService(encryptionKey);
    const metaClient = new MetaInstagramClient(process.env.META_GRAPH_API_VERSION || 'v25.0');
    const candidates = await db.query.instagramAccounts.findMany();

    for (const candidate of candidates) {
      try {
        const accessToken = encryption.decrypt(candidate.encryptedAccessToken);
        const owner = await metaClient.getMediaOwner({ mediaId: event.mediaId, accessToken });
        if (owner?.id === candidate.instagramUserId) {
          return candidate;
        }
      } catch {
        // Ignore token/permission mismatches for non-owning accounts
      }
    }

    return null;
  }

  static async ingestWebhook(payload: unknown) {
    const db = getDb();
    const events = parseInstagramWebhookEvents(payload);

    let storedEvents = 0;
    let duplicateEvents = 0;
    let queuedEvents = 0;
    let unknownAccounts = 0;

    logger.info('Parsed Instagram webhook events', { count: events.length });

    for (const event of events) {
      const providerEventId = `instagram:${event.field}:${event.instagramUserId}:${event.commentId}`;

      try {
        const account = await this.resolveInstagramAccount(event);

        const [eventRecord] = await db
          .insert(schema.webhookEvents)
          .values({
            provider: 'instagram',
            providerEventId,
            organizationId: account?.organizationId ?? null,
            payload: {
              ...event,
              occurredAt: event.occurredAt?.toISOString() ?? null,
            },
          })
          .onConflictDoNothing()
          .returning();

        if (!eventRecord) {
          duplicateEvents += 1;
          logger.info('Duplicate webhook event received, dropping', { providerEventId });
          continue;
        }

        storedEvents += 1;

        if (!account) {
          unknownAccounts += 1;
          logger.warn('Unknown Instagram account for webhook event', {
            providerEventId,
            instagramUserId: event.instagramUserId,
          });
          continue;
        }

        await enqueueWebhookEvent(
          {
            type: 'PROCESS_INSTAGRAM_COMMENT',
            webhookEventId: eventRecord.id,
            instagramAccountId: account.id,
            organizationId: account.organizationId,
            event: {
              field: event.field,
              commentId: event.commentId,
              commenterId: event.commenterId,
              commenterUsername: event.commenterUsername,
              text: event.text,
              mediaId: event.mediaId,
              mediaProductType: event.mediaProductType,
            },
          },
          eventRecord.id
        );

        queuedEvents += 1;
        logger.info('Webhook event ingested and enqueued', {
          webhookEventId: eventRecord.id,
          providerEventId,
          instagramAccountId: account.id,
        });
      } catch (err: any) {
        logger.error('Error ingesting webhook event', {
          error: err.message,
          providerEventId,
        });
      }
    }

    return {
      receivedEvents: events.length,
      storedEvents,
      duplicateEvents,
      queuedEvents,
      unknownAccounts,
    };
  }
}