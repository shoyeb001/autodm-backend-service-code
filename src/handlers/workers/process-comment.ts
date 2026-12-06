import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { DmSenderService, type WorkerQueueMessage } from '../../core/instagram/dm-sender.service.js';
import { logger } from '../../shared/utils/logger.js';

export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchItemFailure[] = [];

  for (const record of event.Records) {
    try {
      const messageBody = JSON.parse(record.body) as WorkerQueueMessage;
      await DmSenderService.handleQueueMessage(messageBody);
    } catch (err: any) {
      logger.error('Failed to process SQS record', {
        error: err?.message || 'Unknown error',
        messageId: record.messageId,
      });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
};