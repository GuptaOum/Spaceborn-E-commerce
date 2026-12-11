import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The app loads the config, which needs these set before the import. No database is touched:
// preflight requests are answered before any route runs.
Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_HOST: 'localhost',
  DB_NAME: 'unused',
  DB_USER: 'unused',
  DB_PASSWORD: 'unused',
  FIREBASE_PROJECT_ID: 'spaceborn-test',
  LOG_LEVEL: 'silent',
  CORS_ORIGIN: '*,https://shop.example',
});

let server: Server;
let base: string;

beforeAll(async () => {
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const preflight = (origin: string) => fetch(`${base}/v1/health`, { method: 'OPTIONS', headers: { Origin: origin } });

describe('CORS credentials', () => {
  it('allows credentials for an origin named in CORS_ORIGIN', async () => {
    const res = await preflight('https://shop.example');
    expect(res.headers.get('access-control-allow-origin')).toBe('https://shop.example');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('never allows credentials for an origin let in only by *', async () => {
    const res = await preflight('https://evil.example');
    expect(res.headers.get('access-control-allow-origin')).toBe('https://evil.example');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });
});
