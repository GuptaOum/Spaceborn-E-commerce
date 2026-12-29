import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Redis going away for longer than a few retries, against a stand-in that answers every command.

const open = new Set<Socket>();
let server: Server;
let port: number;
let cache: typeof import('../src/cache.js');

const start = (on: number) =>
  new Promise<void>((resolve) => {
    server = createServer((socket) => {
      open.add(socket);
      socket.on('close', () => open.delete(socket));
      socket.on('error', () => undefined);
      // Every command arrives as an array ("*3\r\n$7\r\nPUBLISH..."), one reply each.
      socket.on('data', (data) => {
        for (const line of data.toString().split('\r\n')) {
          if (/^\*\d+$/.test(line)) socket.write(data.toString().includes('PUBLISH') ? ':1\r\n' : '+OK\r\n');
        }
      });
    }).listen(on, '127.0.0.1', () => resolve());
  });

const stop = () =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    for (const socket of open) socket.destroy();
  });

const until = async (check: () => Promise<boolean>, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

beforeAll(async () => {
  await start(0);
  port = (server.address() as AddressInfo).port;
  Object.assign(process.env, {
    FIREBASE_PROJECT_ID: 'test', DB_HOST: '127.0.0.1', DB_NAME: 'unused', DB_USER: 'unused', DB_PASSWORD: 'unused',
    REDIS_URL: `redis://127.0.0.1:${port}`,
  });
  cache = await import('../src/cache.js');
  await cache.connectCache();
});

afterAll(async () => {
  await cache.closeCache();
  await stop();
});

describe('redis outage', () => {
  it('publishes again once redis is back, without a restart', async () => {
    expect(await cache.cachePublish('alerts', 'one')).toBe(true);
    await stop();
    expect(await until(async () => !(await cache.cachePublish('alerts', 'lost')), 2_000)).toBe(true);
    // Longer than the old client kept trying (three retries, about 1.2 seconds).
    await new Promise((r) => setTimeout(r, 3_000));
    await start(port);
    expect(await until(() => cache.cachePublish('alerts', 'two'), 8_000)).toBe(true);
  }, 20_000);
});
