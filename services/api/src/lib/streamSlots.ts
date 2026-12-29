import type { Response } from 'express';

// Concurrent long-lived requests held by this API process: server-sent event streams (a socket,
// timers, a pub/sub listener, and for tracking a Postgres poll) and uploads being buffered. Both one
// caller and the whole process get a ceiling. Per process on purpose: a request lives on one task.
const counts = new Map<string, number>();

/** Takes a slot, or returns null when the caller or the process is at its limit. Call release once. */
export function acquireStream(kind: string, owner: string, perOwner: number, perProcess: number): (() => void) | null {
  const ownerKey = `${kind}:${owner}`;
  const total = counts.get(kind) ?? 0;
  const mine = counts.get(ownerKey) ?? 0;
  if (total >= perProcess || mine >= perOwner) return null;
  counts.set(kind, total + 1);
  counts.set(ownerKey, mine + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    counts.set(kind, (counts.get(kind) ?? 1) - 1);
    const left = (counts.get(ownerKey) ?? 1) - 1;
    if (left > 0) counts.set(ownerKey, left);
    else counts.delete(ownerKey);
  };
}

/**
 * Gives a slot back when the response ends. False when the caller had already hung up (during an
 * auth or database wait, say): "close" has fired by then and never will again, so the slot is given
 * back at once and the handler should stop.
 */
export function releaseOnClose(res: Response, release: () => void): boolean {
  if (res.closed || res.destroyed) {
    release();
    return false;
  }
  res.on('close', release);
  return true;
}

export function openStreams(kind: string): number {
  return counts.get(kind) ?? 0;
}
