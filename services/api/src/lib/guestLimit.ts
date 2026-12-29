import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import { HttpError } from '../errors.js';
import { consume, type Window } from './rateLimit.js';

/** The copilot calls the public catalog over the private network with the shared internal token. */
export function isInternalCall(req: Request): boolean {
  const sent = req.get('x-internal-token');
  const token = config.COPILOT_TOKEN;
  if (!sent || !token) return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Signature of a load-test pass: made from the copilot token, which never leaves the stack. */
export const loadTestSignature = (token: string, expires: string) =>
  crypto.createHmac('sha256', token).update(`loadtest:${expires}`).digest('hex');

const LOAD_TEST_MAX_SECONDS = 3600;

/**
 * `ops/spaceborn.sh loadtest` sends every shopper from one address, so its requests carry a pass,
 * "<expiry>.<signature>", that lifts the catalog's per-address limits until it expires.
 */
export function isLoadTest(req: Request, nowSeconds = Date.now() / 1000): boolean {
  const [expires, signature] = (req.get('x-load-test') ?? '').split('.');
  if (!expires || !signature || !config.COPILOT_TOKEN || !/^\d{10}$/.test(expires)) return false;
  const left = Number(expires) - nowSeconds;
  if (left <= 0 || left > LOAD_TEST_MAX_SECONDS) return false;
  const a = Buffer.from(signature);
  const b = Buffer.from(loadTestSignature(config.COPILOT_TOKEN, expires));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function clientKey(req: Request): string {
  return req.user ? `u:${req.user.uid}` : `ip:${req.ip ?? 'unknown'}`;
}

/** Shared (Redis) fixed-window limit per caller for public routes. `when` limits only some requests. */
export function limitRequests(windows: Window[], when: (req: Request) => boolean = () => true) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!when(req) || isInternalCall(req)) return next();
    const limit = await consume(clientKey(req), windows);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfter));
      throw new HttpError(429, 'rate_limited', 'Too many requests. Please wait a moment and try again.');
    }
    next();
  };
}
