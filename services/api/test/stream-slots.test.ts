import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import { describe, expect, it } from 'vitest';
import { acquireStream, openStreams, releaseOnClose } from '../src/lib/streamSlots.js';

const response = (state: { closed: boolean; destroyed: boolean }) => Object.assign(new EventEmitter(), state) as unknown as Response;

describe('releaseOnClose', () => {
  it('gives the slot back when the response ends', () => {
    const res = response({ closed: false, destroyed: false });
    expect(releaseOnClose(res, acquireStream('live', 'a', 1, 1)!)).toBe(true);
    expect(openStreams('live')).toBe(1);
    res.emit('close');
    expect(openStreams('live')).toBe(0);
  });

  it('gives the slot back at once when the caller hung up before it was taken', () => {
    const res = response({ closed: true, destroyed: true });
    expect(releaseOnClose(res, acquireStream('gone', 'a', 1, 1)!)).toBe(false);
    expect(openStreams('gone')).toBe(0);
  });
});
