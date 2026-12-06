export function sanitizeLogMessage(value: unknown, maxLength = 300): string {
  const raw =
    value instanceof Error
      ? value.message
      : typeof value === 'string'
        ? value
        : 'Unknown error';

  const masked = raw
    .replace(/(access_token|client_secret|refresh_token)=([^&\s]+)/gi, '$1=[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');

  return masked.length > maxLength ? `${masked.slice(0, maxLength)}...` : masked;
}

export const logger = {
  info: (msg: string, meta?: Record<string, unknown>) => {
    console.log(
      JSON.stringify({ level: 'INFO', message: msg, ...meta, timestamp: new Date().toISOString() })
    );
  },
  warn: (msg: string, meta?: Record<string, unknown>) => {
    console.warn(
      JSON.stringify({ level: 'WARN', message: msg, ...meta, timestamp: new Date().toISOString() })
    );
  },
  error: (msg: string, meta?: Record<string, unknown>) => {
    console.error(
      JSON.stringify({ level: 'ERROR', message: msg, ...meta, timestamp: new Date().toISOString() })
    );
  },
};
