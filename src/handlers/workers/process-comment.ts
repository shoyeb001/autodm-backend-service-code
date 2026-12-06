import type { Context, SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { DmSenderService, type WorkerQueueMessage } from '../../core/instagram/dm-sender.service.js';
import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';

export const handler = async (event: SQSEvent, context?: Context): Promise<SQSBatchResponse> => {
  const batchStartedAt = Date.now();
  const awsRequestId = context?.awsRequestId;
  const batchItemFailures: SQSBatchItemFailure[] = [];

  logger.info('worker.sqs.batch_started', {
    awsRequestId,
    recordCount: event.Records.length,
  });

  for (const record of event.Records) {
    const recordStartedAt = Date.now();
    const receiveCount = record.attributes?.ApproximateReceiveCount ?? null;

    let messageBody: WorkerQueueMessage;
    try {
      messageBody = JSON.parse(record.body) as WorkerQueueMessage;
    } catch (err) {
      logger.error('worker.sqs.record_invalid_json', {
        awsRequestId,
        messageId: record.messageId,
        receiveCount,
        errorMessage: sanitizeLogMessage(err),
      });
      // Malformed JSON will never succeed on retry; skip adding to batchItemFailures
      continue;
    }

    try {
      logger.info('worker.sqs.record_started', {
        awsRequestId,
        messageId: record.messageId,
        receiveCount,
        messageType: messageBody.type ?? 'PROCESS_INSTAGRAM_COMMENT',
      });

      await DmSenderService.handleQueueMessage(messageBody);

      logger.info('worker.sqs.record_succeeded', {
        awsRequestId,
        messageId: record.messageId,
        durationMs: Date.now() - recordStartedAt,
      });
    } catch (err) {
      logger.error('worker.sqs.record_failed', {
        awsRequestId,
        messageId: record.messageId,
        receiveCount,
        errorName: err instanceof Error ? err.name : 'UnknownError',
        errorMessage: sanitizeLogMessage(err),
        durationMs: Date.now() - recordStartedAt,
      });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  logger.info('worker.sqs.batch_completed', {
    awsRequestId,
    totalRecords: event.Records.length,
    failedRecords: batchItemFailures.length,
    durationMs: Date.now() - batchStartedAt,
  });

  return { batchItemFailures };
};
