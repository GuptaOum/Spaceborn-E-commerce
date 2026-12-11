import type { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';

// Rate limits and guest limits key on req.ip. These pin which X-Forwarded-For entry it takes behind
// the two documented chains, so a spoofed header can never pick the address that gets counted.
Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_HOST: 'localhost',
  DB_NAME: 'unused',
  DB_USER: 'unused',
  DB_PASSWORD: 'unused',
  FIREBASE_PROJECT_ID: 'spaceborn-test',
  LOG_LEVEL: 'silent',
});

/** The app's own trust-proxy setting for a hop count, as createApp applies it. */
async function trustSetting(hops: number) {
  process.env.TRUST_PROXY_HOPS = String(hops);
  vi.resetModules();
  const { createApp } = await import('../src/app.js');
  return createApp().get('trust proxy') as unknown;
}

/** The req.ip a request with this X-Forwarded-For gets under that setting. */
async function ipFor(setting: unknown, forwardedFor: string) {
  const probe = express();
  probe.set('trust proxy', setting);
  probe.get('/', (req, res) => res.send(req.ip));
  const server = probe.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
      headers: { 'X-Forwarded-For': forwardedFor },
    });
    return await res.text();
  } finally {
    server.close();
  }
}

describe('client address behind the proxies', () => {
  it('ALB only (1 hop): the address the ALB appended, not one the client sent', async () => {
    const setting = await trustSetting(1);
    expect(setting).toBe(1);
    // The client sent "6.6.6.6"; the ALB appended the real peer.
    expect(await ipFor(setting, '6.6.6.6, 203.0.113.7')).toBe('203.0.113.7');
  });

  it('CloudFront then ALB (2 hops): the viewer address CloudFront appended', async () => {
    const setting = await trustSetting(2);
    expect(setting).toBe(2);
    // Client-sent value, the viewer CloudFront saw, then the CloudFront edge the ALB saw.
    expect(await ipFor(setting, '6.6.6.6, 203.0.113.7, 130.176.0.10')).toBe('203.0.113.7');
  });

  it('a header with fewer entries than hops falls back to the nearest proxy, never a forged value', async () => {
    const setting = await trustSetting(2);
    expect(await ipFor(setting, '203.0.113.7')).toBe('203.0.113.7');
    expect(await ipFor(1, '6.6.6.6, 6.6.6.7, 203.0.113.7')).toBe('203.0.113.7');
  });
});
