import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';

const sqsClient = new SQSClient({});

export async function enqueueWebhookEvent(
  payload: Record<string, unknown>,
  eventId: string,
  delaySeconds?: number
) {
  const queueUrl = process.env.QUEUE_URL;
  if (!queueUrl) {
    logger.error('sqs.enqueue.missing_queue_url', { eventId });
    throw new Error('QUEUE_URL environment variable is not defined');
  }

  const clampedDelay =
    typeof delaySeconds === 'number' && delaySeconds > 0
      ? Math.min(900, Math.floor(delaySeconds))
      : undefined;

  const messageType = typeof payload.type === 'string' ? payload.type : 'UNKNOWN';

  try {
    const command = new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify(payload),
      ...(clampedDelay ? { DelaySeconds: clampedDelay } : {}),
      MessageAttributes: {
        eventId: {
          DataType: 'String',
          StringValue: eventId,
        },
      },
    });

    const result = await sqsClient.send(command);

    logger.info('sqs.enqueue.succeeded', {
      eventId,
      messageType,
      sqsMessageId: result.MessageId,
      delaySeconds: clampedDelay ?? 0,
    });

    return result;
  } catch (err) {
    logger.error('sqs.enqueue.failed', {
      eventId,
      messageType,
      delaySeconds: clampedDelay ?? 0,
      errorName: err instanceof Error ? err.name : 'UnknownError',
      errorMessage: sanitizeLogMessage(err),
    });
    throw err;
  }
}
