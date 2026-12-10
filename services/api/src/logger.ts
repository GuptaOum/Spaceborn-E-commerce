import pino from 'pino';
import { currentRequestId } from './lib/requestContext.js';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  // Every line logged while handling a request, outbox event or stream message carries its id.
  mixin: () => {
    const requestId = currentRequestId();
    return requestId ? { requestId } : {};
  },
  redact: ['req.headers.authorization', 'req.headers.cookie', '*.handover_otp', '*.password'],
});
