import { createHmac, timingSafeEqual } from 'node:crypto';
import { getDb, schema } from '../../infra/database/client.js';
import { MetaInstagramClient } from '../../infra/instagram/graph-api.client.js';
import { enqueueWebhookEvent } from '../../infra/sqs/queue.client.js';
import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';
import { TokenEncryptionService } from '../../shared/utils/token-encryption.js';

export interface ParsedWebhookEvent {
  field: 'comments' | 'live_comments' | 'messages';
  instagramUserId: string;
  commentId: string; // For messages, this is message.mid
  parentId: string | null;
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

  if (!commentId || !text || !instagramUserId) {
    logger.warn('webhook.parse.comment_incomplete', {
      field,
      hasCommentId: Boolean(commentId),
      hasText: Boolean(text),
      hasInstagramUserId: Boolean(instagramUserId),
    });
    return null;
  }

  const from = isRecord(value.from) ? value.from : undefined;
  const media = isRecord(value.media) ? value.media : undefined;
  const entryTime = typeof entry.time === 'number' ? new Date(entry.time * 1000) : null;

  return {
    field,
    instagramUserId,
    commentId,
    parentId: stringValue(value.parentId),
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
  if (!message) return null;

  if (message.is_echo === true) {
    logger.info('webhook.parse.message_echo_skipped', { entryId: stringValue(entry.id) });
    return null;
  }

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
    parentId: null,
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
    logger.warn('webhook.parse.ignored_payload_shape', {
      isRecord: isRecord(payload),
      objectType: isRecord(payload) ? payload.object : null,
      hasEntries: isRecord(payload) && Array.isArray(payload.entry),
    });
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
        logger.error('webhook.signature.no_secret_configured');
        return false;
      }
      logger.warn('webhook.signature.bypassed_non_prod');
      return true;
    }

    if (!signatureHeader || !signatureHeader.startsWith(SIGNATURE_PREFIX)) {
      logger.warn('webhook.signature.missing_or_bad_prefix', {
        hasHeader: Boolean(signatureHeader),
      });
      return false;
    }

    const providedHex = signatureHeader.slice(SIGNATURE_PREFIX.length);
    if (!/^[a-f\d]{64}$/i.test(providedHex)) {
      logger.warn('webhook.signature.invalid_hex_format');
      return false;
    }

    const provided = Buffer.from(providedHex, 'hex');
    const rawBuffer = Buffer.from(rawBody, 'utf8');

    const matched = secrets.some((secret) => {
      const expected = createHmac('sha256', secret).update(rawBuffer).digest();
      return provided.length === expected.length && timingSafeEqual(provided, expected);
    });

    if (!matched) {
      logger.warn('webhook.signature.hmac_mismatch', { configuredSecretCount: secrets.length });
    }

    return matched;
  }

  private static async resolveInstagramAccount(event: ParsedWebhookEvent, providerEventId: string) {
    const db = getDb();
    const directAccount = await db.query.instagramAccounts.findFirst({
      where: (fields, { eq }) => eq(fields.instagramUserId, event.instagramUserId),
    });

    if (directAccount) {
      logger.info('webhook.account.resolved', {
        providerEventId,
        strategy: 'direct',
        instagramAccountId: directAccount.id,
        organizationId: directAccount.organizationId,
      });
      return directAccount;
    }

    if (!event.mediaId) {
      logger.warn('webhook.account.not_found_no_media_fallback', {
        providerEventId,
        instagramUserId: event.instagramUserId,
      });
      return null;
    }

    const encryptionKey = process.env.ENCRYPTION_KEY;
    if (!encryptionKey) {
      logger.error('webhook.account.missing_encryption_key_for_fallback', { providerEventId });
      return null;
    }

    const encryption = new TokenEncryptionService(encryptionKey);
    const metaClient = new MetaInstagramClient(process.env.META_GRAPH_API_VERSION || 'v25.0');
    const candidates = await db.query.instagramAccounts.findMany();

    logger.info('webhook.account.fallback_lookup_started', {
      providerEventId,
      mediaId: event.mediaId,
      candidateCount: candidates.length,
    });

    for (const candidate of candidates) {
      try {
        const accessToken = encryption.decrypt(candidate.encryptedAccessToken);
        const owner = await metaClient.getMediaOwner({ mediaId: event.mediaId, accessToken });
        if (owner?.id === candidate.instagramUserId) {
          logger.info('webhook.account.resolved', {
            providerEventId,
            strategy: 'media_owner',
            instagramAccountId: candidate.id,
            organizationId: candidate.organizationId,
          });
          return candidate;
        }
      } catch {
        // Ignore token/permission mismatches for non-owning accounts
      }
    }

    logger.warn('webhook.account.not_found_after_fallback', {
      providerEventId,
      instagramUserId: event.instagramUserId,
      mediaId: event.mediaId,
    });
    return null;
  }

  static async ingestWebhook(payload: unknown) {
    const db = getDb();
    const events = parseInstagramWebhookEvents(payload);

    let storedEvents = 0;
    let duplicateEvents = 0;
    let queuedEvents = 0;
    let unknownAccounts = 0;
    let failedEvents = 0;

    logger.info('webhook.ingest.events_parsed', { count: events.length });

    for (const event of events) {
      const providerEventId = `instagram:${event.field}:${event.instagramUserId}:${event.commentId}`;

      logger.info('webhook.event.processing_started', {
        providerEventId,
        field: event.field,
        instagramUserId: event.instagramUserId,
        commentId: event.commentId,
        parentId: event.parentId,
        mediaId: event.mediaId,
        mediaProductType: event.mediaProductType,
        textLength: event.text.length,
      });

      try {
        const account = await this.resolveInstagramAccount(event, providerEventId);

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
          logger.info('webhook.event.duplicate_dropped', { providerEventId });
          continue;
        }

        storedEvents += 1;
        logger.info('webhook.event.stored', {
          webhookEventId: eventRecord.id,
          providerEventId,
        });

        if (!account) {
          unknownAccounts += 1;
          logger.warn('webhook.event.unknown_account', {
            webhookEventId: eventRecord.id,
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
        logger.info('webhook.event.queued_for_worker', {
          webhookEventId: eventRecord.id,
          providerEventId,
          instagramAccountId: account.id,
          organizationId: account.organizationId,
        });
      } catch (err) {
        failedEvents += 1;
        logger.error('webhook.event.ingest_failed', {
          providerEventId,
          errorName: err instanceof Error ? err.name : 'UnknownError',
          errorMessage: sanitizeLogMessage(err),
        });
      }
    }

    return {
      receivedEvents: events.length,
      storedEvents,
      duplicateEvents,
      queuedEvents,
      unknownAccounts,
      failedEvents,
    };
  }
}
