import type { Request } from 'express';
import { beforeAll, describe, expect, it } from 'vitest';

const TOKEN = 'copilot-token-for-tests-0123456789';
const NOW = 1_800_000_000;
let limits: typeof import('../src/lib/guestLimit.js');

const request = (pass?: string) => ({ get: (name: string) => (name === 'x-load-test' ? pass : undefined) }) as unknown as Request;
const pass = (expires: number, token = TOKEN) => `${expires}.${limits.loadTestSignature(token, String(expires))}`;

beforeAll(async () => {
  Object.assign(process.env, {
    FIREBASE_PROJECT_ID: 'test', DB_HOST: '127.0.0.1', DB_NAME: 'unused', DB_USER: 'unused', DB_PASSWORD: 'unused',
    COPILOT_TOKEN: TOKEN,
  });
  limits = await import('../src/lib/guestLimit.js');
});

describe('load-test pass', () => {
  it('accepts a signed pass that has not expired', () => {
    expect(limits.isLoadTest(request(pass(NOW + 1800)), NOW)).toBe(true);
  });

  it('refuses a missing, expired, too long-lived or forged pass', () => {
    expect(limits.isLoadTest(request(), NOW)).toBe(false);
    expect(limits.isLoadTest(request(pass(NOW - 1)), NOW)).toBe(false);
    expect(limits.isLoadTest(request(pass(NOW + 86_400)), NOW)).toBe(false);
    expect(limits.isLoadTest(request(pass(NOW + 1800, 'someone-elses-token-0123456789')), NOW)).toBe(false);
    expect(limits.isLoadTest(request(`${NOW + 1800}.${TOKEN}`), NOW)).toBe(false);
  });
});
