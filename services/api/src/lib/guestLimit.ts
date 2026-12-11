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
