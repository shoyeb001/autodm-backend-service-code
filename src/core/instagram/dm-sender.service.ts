import { and, eq, sql } from 'drizzle-orm';
import { getDb, schema } from '../../infra/database/client.js';
import {
  InstagramApiError,
  MetaInstagramClient,
  type DmButton,
  type DmCarouselCard,
} from '../../infra/instagram/graph-api.client.js';
import { enqueueWebhookEvent } from '../../infra/sqs/queue.client.js';
import { logger } from '../../shared/utils/logger.js';
import { TokenEncryptionService } from '../../shared/utils/token-encryption.js';

interface StoredTrigger {
  type: 'COMMENT_CONTAINS' | 'COMMENT_EXACT' | 'ALL_COMMENTS' | 'STORY_INTERACTION';
  keyword: string;
  keywords?: string[];
  excludeKeywords?: string[];
  mentionsOnly?: boolean;
  mediaId?: string;
  mediaProductType?: 'FEED' | 'REELS' | 'STORY';
  storyReplies?: boolean;
  storyReplyMode?: 'KEYWORDS' | 'ALL_REPLIES';
}

interface StoredAction {
  type?: 'SEND_DM';
  message: string;
  dmType?: 'BUTTON' | 'MESSAGE' | 'CAROUSEL';
  headline?: string;
  description?: string;
  buttons?: DmButton[];
  cards?: DmCarouselCard[];
  imageUrl?: string;
  delaySeconds?: number;
}

interface CommentEventInput {
  field: 'comments' | 'live_comments' | 'messages';
  commentId: string;
  commenterId: string | null;
  commenterUsername: string | null;
  text: string;
  mediaId: string | null;
  mediaProductType: string | null;
}

interface ProcessCommentMessage {
  type?: 'PROCESS_INSTAGRAM_COMMENT';
  webhookEventId?: string;
  eventId?: string; // legacy payload support
  instagramAccountId?: string;
  organizationId?: string;
  event?: CommentEventInput;
  commentData?: Record<string, any>; // legacy payload support
}

interface SendDmMessage {
  type: 'SEND_INSTAGRAM_DM';
  webhookEventId: string;
  instagramAccountId: string;
  organizationId: string;
  automationId: string;
  commentId: string;
  recipientId?: string;
  action: StoredAction;
}

export type WorkerQueueMessage = ProcessCommentMessage | SendDmMessage;

const MAX_DM_ATTEMPTS = 5;

function computeRateLimitBackoffSeconds(attemptCount: number, retryAfterSeconds?: number): number {
  if (retryAfterSeconds && retryAfterSeconds > 0) {
    const jitter = Math.floor(Math.random() * 5);
    return Math.min(900, retryAfterSeconds + jitter);
  }
  const baseSeconds = 10 * Math.pow(2, Math.max(0, attemptCount - 1)); // 10, 20, 40, 80...
  const jitter = Math.floor(Math.random() * 10);
  return Math.min(900, baseSeconds + jitter);
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase();
}

function matchesAutomationTrigger(input: CommentEventInput, trigger: StoredTrigger): boolean {
  if (trigger.mediaId && trigger.mediaId !== input.mediaId) {
    return false;
  }

  if (trigger.type === 'STORY_INTERACTION') {
    if (input.field !== 'messages') return false;
    if (input.mediaProductType !== 'STORY') return false;
    if (trigger.storyReplyMode === 'ALL_REPLIES') {
      return true;
    }
  } else {
    if (input.field === 'messages') {
      return false;
    }
  }

  const normalizedComment = normalizeText(input.text);
  const excludeKeywords = (trigger.excludeKeywords ?? []).map(normalizeText);
  if (excludeKeywords.some((k) => k && normalizedComment.includes(k))) {
    return false;
  }

  if (trigger.mentionsOnly && !input.text.includes('@')) {
    return false;
  }

  if (trigger.type === 'ALL_COMMENTS') {
    return true;
  }

  const keywords = trigger.keywords?.length ? trigger.keywords : [trigger.keyword];
  const normalizedKeywords = keywords.map(normalizeText).filter(Boolean);

  if (trigger.type === 'COMMENT_EXACT') {
    return normalizedKeywords.some((k) => normalizedComment === k);
  }

  return normalizedKeywords.some((k) => normalizedComment.includes(k));
}

function normalizeLegacyEvent(message: ProcessCommentMessage): CommentEventInput | null {
  if (message.event) return message.event;
  if (!message.commentData) return null;

  const raw = message.commentData;
  const commentId = typeof raw.id === 'string' ? raw.id : null;
  if (!commentId) return null;

  return {
    field: 'comments',
    commentId,
    commenterId: typeof raw.from?.id === 'string' ? raw.from.id : null,
    commenterUsername: typeof raw.from?.username === 'string' ? raw.from.username : null,
    text: typeof raw.text === 'string' ? raw.text : '',
    mediaId: typeof raw.media?.id === 'string' ? raw.media.id : null,
    mediaProductType:
      typeof raw.media?.media_product_type === 'string' ? raw.media.media_product_type : null,
  };
}

export class DmSenderService {
  private static getClients() {
    const encryptionKey = process.env.ENCRYPTION_KEY;
    if (!encryptionKey) {
      throw new Error('ENCRYPTION_KEY environment variable is not defined');
    }
    return {
      encryption: new TokenEncryptionService(encryptionKey),
      instagramClient: new MetaInstagramClient(process.env.META_GRAPH_API_VERSION || 'v25.0'),
    };
  }

  static async handleQueueMessage(message: WorkerQueueMessage): Promise<void> {
    if (message.type === 'SEND_INSTAGRAM_DM') {
      await this.executeDmDispatch(message);
      return;
    }

    await this.processCommentEvent(message);
  }

  static async processCommentEvent(message: ProcessCommentMessage): Promise<void> {
    const webhookEventId = message.webhookEventId ?? message.eventId;
    const { instagramAccountId, organizationId } = message;
    const event = normalizeLegacyEvent(message);

    if (!webhookEventId || !instagramAccountId || !organizationId || !event) {
      logger.warn('Skipping malformed comment worker message', { webhookEventId });
      return;
    }

    const db = getDb();

    const activeAutomations = await db.query.automations.findMany({
      where: and(
        eq(schema.automations.instagramAccountId, instagramAccountId),
        eq(schema.automations.organizationId, organizationId),
        eq(schema.automations.status, 'ACTIVE')
      ),
    });

    logger.info('Evaluating active automations for event', {
      webhookEventId,
      instagramAccountId,
      field: event.field,
      mediaId: event.mediaId,
      activeCount: activeAutomations.length,
    });

    for (const auto of activeAutomations) {
      const trigger = auto.trigger as StoredTrigger;
      const action = auto.action as StoredAction;

      if (!matchesAutomationTrigger(event, trigger)) {
        continue;
      }

      const executionState = await this.claimExecution({
        organizationId,
        automationId: auto.id,
        sourceEventId: webhookEventId,
      });

      if (!executionState.shouldExecute) {
        logger.info('Execution already completed or skipped, skipping', {
          automationId: auto.id,
          webhookEventId,
          status: executionState.status,
        });
        continue;
      }

      const isLiveComment = event.field === 'live_comments';
      const configuredDelay = action.delaySeconds ?? 0;
      const effectiveDelay = isLiveComment ? 0 : configuredDelay;

      if (effectiveDelay > 0) {
        if (effectiveDelay > 900) {
          logger.warn('Delay exceeds SQS 900s maximum; clamping to 900s', {
            automationId: auto.id,
            configuredDelay,
          });
        }

        await db
          .update(schema.automationExecutions)
          .set({ status: 'PENDING' })
          .where(eq(schema.automationExecutions.id, executionState.executionId));

        await enqueueWebhookEvent(
          {
            type: 'SEND_INSTAGRAM_DM',
            webhookEventId,
            instagramAccountId,
            organizationId,
            automationId: auto.id,
            commentId: event.commentId,
            ...(event.field === 'messages' && event.commenterId
              ? { recipientId: event.commenterId }
              : {}),
            action,
          },
          `${webhookEventId}:${auto.id}:dm`,
          effectiveDelay
        );

        logger.info('Delayed Instagram DM scheduled via SQS', {
          automationId: auto.id,
          executionId: executionState.executionId,
          delaySeconds: Math.min(effectiveDelay, 900),
        });
        continue;
      }

      await this.executeDmDispatch({
        type: 'SEND_INSTAGRAM_DM',
        webhookEventId,
        instagramAccountId,
        organizationId,
        automationId: auto.id,
        commentId: event.commentId,
        ...(event.field === 'messages' && event.commenterId
          ? { recipientId: event.commenterId }
          : {}),
        action,
      });
    }
  }

  private static async claimExecution(input: {
    organizationId: string;
    automationId: string;
    sourceEventId: string;
  }): Promise<{ shouldExecute: boolean; executionId: string; status: string }> {
    const db = getDb();

    const [inserted] = await db
      .insert(schema.automationExecutions)
      .values({
        organizationId: input.organizationId,
        automationId: input.automationId,
        sourceEventId: input.sourceEventId,
        status: 'PROCESSING',
        startedAt: new Date(),
        attemptCount: 1,
      })
      .onConflictDoNothing()
      .returning();

    if (inserted) {
      return { shouldExecute: true, executionId: inserted.id, status: inserted.status };
    }

    const existing = await db.query.automationExecutions.findFirst({
      where: and(
        eq(schema.automationExecutions.automationId, input.automationId),
        eq(schema.automationExecutions.sourceEventId, input.sourceEventId)
      ),
    });

    if (!existing) {
      throw new Error('Failed to load existing automation execution record');
    }

    if (existing.status === 'SUCCESS' || existing.status === 'SKIPPED') {
      return { shouldExecute: false, executionId: existing.id, status: existing.status };
    }

    const [updated] = await db
      .update(schema.automationExecutions)
      .set({
        status: 'PROCESSING',
        startedAt: new Date(),
        attemptCount: sql`${schema.automationExecutions.attemptCount} + 1`,
      })
      .where(eq(schema.automationExecutions.id, existing.id))
      .returning();

    return {
      shouldExecute: true,
      executionId: updated?.id ?? existing.id,
      status: 'PROCESSING',
    };
  }

  private static async executeDmDispatch(job: SendDmMessage): Promise<void> {
    const db = getDb();

    let execution = await db.query.automationExecutions.findFirst({
      where: and(
        eq(schema.automationExecutions.automationId, job.automationId),
        eq(schema.automationExecutions.sourceEventId, job.webhookEventId)
      ),
    });

    if (execution?.status === 'SUCCESS' || execution?.status === 'SKIPPED') {
      logger.info('DM execution already completed, skipping', {
        automationId: job.automationId,
        webhookEventId: job.webhookEventId,
      });
      return;
    }

    if (execution && execution.status !== 'PROCESSING') {
      const shouldIncrement = execution.status === 'RETRYING' || execution.status === 'FAILED';
      const [updated] = await db
        .update(schema.automationExecutions)
        .set({
          status: 'PROCESSING',
          startedAt: execution.startedAt ?? new Date(),
          ...(shouldIncrement
            ? { attemptCount: sql`${schema.automationExecutions.attemptCount} + 1` }
            : {}),
        })
        .where(eq(schema.automationExecutions.id, execution.id))
        .returning();
      if (updated) execution = updated;
    }

    try {
      const igAccount = await db.query.instagramAccounts.findFirst({
        where: and(
          eq(schema.instagramAccounts.id, job.instagramAccountId),
          eq(schema.instagramAccounts.organizationId, job.organizationId)
        ),
      });

      if (!igAccount) {
        throw new Error('Connected Instagram account for automation was not found.');
      }

      const { encryption, instagramClient } = this.getClients();
      const accessToken = encryption.decrypt(igAccount.encryptedAccessToken);

      const reply = await instagramClient.sendPrivateReply({
        instagramUserId: igAccount.instagramUserId,
        accessToken,
        commentId: job.commentId,
        ...(job.recipientId ? { recipientId: job.recipientId } : {}),
        message: job.action.message,
        ...(job.action.dmType ? { dmType: job.action.dmType } : {}),
        ...(job.action.headline ? { headline: job.action.headline } : {}),
        ...(job.action.description ? { description: job.action.description } : {}),
        ...(job.action.buttons ? { buttons: job.action.buttons } : {}),
        ...(job.action.imageUrl ? { imageUrl: job.action.imageUrl } : {}),
        ...(job.action.cards ? { cards: job.action.cards } : {}),
      });

      if (execution) {
        await db
          .update(schema.automationExecutions)
          .set({
            status: 'SUCCESS',
            completedAt: new Date(),
            errorCode: null,
            errorMessage: null,
          })
          .where(eq(schema.automationExecutions.id, execution.id));
      }

      logger.info('Instagram DM sent successfully', {
        automationId: job.automationId,
        executionId: execution?.id,
        recipientId: reply.recipient_id,
        messageId: reply.message_id,
      });
    } catch (err: any) {
      const attemptCount = execution?.attemptCount ?? 1;
      const isApiError = err instanceof InstagramApiError;
      const retryable = isApiError ? err.retryable : false;
      const rateLimited = isApiError ? err.rateLimited : false;
      const hasAttemptsRemaining = attemptCount < MAX_DM_ATTEMPTS;

      const errorCode = isApiError ? String(err.code) : err?.name || 'UNKNOWN_ERROR';
      const errorMessage = err?.message || 'Failed to send Instagram DM';

      // On Meta rate limit (429 or error codes 4/17/32/613), re-enqueue with jittered backoff
      if (rateLimited && hasAttemptsRemaining) {
        const delaySeconds = computeRateLimitBackoffSeconds(attemptCount, err.retryAfterSeconds);

        if (execution) {
          await db
            .update(schema.automationExecutions)
            .set({
              status: 'RETRYING',
              completedAt: null,
              errorCode,
              errorMessage,
            })
            .where(eq(schema.automationExecutions.id, execution.id));
        }

        await enqueueWebhookEvent(
          job as unknown as Record<string, unknown>,
          `${job.webhookEventId}:${job.automationId}:retry:${attemptCount}`,
          delaySeconds
        );

        logger.warn('Meta API rate limit hit; scheduled jittered backoff retry', {
          automationId: job.automationId,
          executionId: execution?.id,
          attemptCount,
          delaySeconds,
          errorCode,
        });
        return;
      }

      const willRetryViaSqs = retryable && !rateLimited && hasAttemptsRemaining;

      logger.error('Failed to send Instagram DM', {
        automationId: job.automationId,
        executionId: execution?.id,
        attemptCount,
        willRetryViaSqs,
        errorCode,
        errorMessage,
      });

      if (execution) {
        await db
          .update(schema.automationExecutions)
          .set({
            status: willRetryViaSqs ? 'RETRYING' : 'FAILED',
            completedAt: willRetryViaSqs ? null : new Date(),
            errorCode,
            errorMessage,
          })
          .where(eq(schema.automationExecutions.id, execution.id));
      }

      // Let SQS retry non-rate-limit transient errors (5xx/network) via batchItemFailures
      if (willRetryViaSqs) {
        throw err;
      }
    }
  }
}