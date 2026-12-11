'use client';

import { useEffect, useRef, useState } from 'react';
import { streamServerEvents } from '@spaceborn/web-core/api';

// Seller Hub's live line to the shop: GET /v1/vendor/alerts, a server-sent stream fed by the
// seller-alerts Kafka consumer group. It reconnects on its own with a growing pause, and says so
// when the server has live alerts switched off (asking again every minute); the 20-second refresh
// keeps working either way.

export type SellerAlert =
  | { type: 'new_order'; orderId: string; orderNumber: number; items: number; firstItem: string | null; total: number; at: string }
  | { type: 'order_cancelled'; orderId: string; orderNumber: number; at: string };

export type LiveState = 'connecting' | 'live' | 'off';

const RETRY_MS = [1_000, 3_000, 10_000, 30_000];
/** Live alerts were off on the server (say, a Redis blip); ask again this often. */
const OFF_RETRY_MS = 60_000;

export function useLiveAlerts(onAlert: (alert: SellerAlert) => void): LiveState {
  const [state, setState] = useState<LiveState>('connecting');
  // The latest handler, so a re-render does not reopen the stream.
  const handler = useRef(onAlert);
  handler.current = onAlert;

  useEffect(() => {
    const abort = new AbortController();
    let attempt = 0;
    const seen = new Set<string>();

    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        abort.signal.addEventListener('abort', () => {
          clearTimeout(t);
          resolve();
        });
      });

    (async () => {
      while (!abort.signal.aborted) {
        let off = false;
        try {
          for await (const frame of streamServerEvents<SellerAlert & { reason?: string }>('/vendor/alerts', {}, abort.signal)) {
            if (frame.event === 'ready') {
              attempt = 0;
              setState('live');
            } else if (frame.event === 'unavailable') {
              off = true;
            } else if (frame.event === 'new_order' || frame.event === 'order_cancelled') {
              // Delivery is at least once: the same alert twice shows once.
              const key = `${frame.event}:${frame.data.orderId}`;
              if (seen.has(key)) continue;
              seen.add(key);
              handler.current(frame.data);
            }
          }
        } catch {
          // Network blip or the server recycled the stream: fall through and reconnect.
        }
        if (abort.signal.aborted) return;
        if (off) {
          setState('off');
          await wait(OFF_RETRY_MS);
          continue;
        }
        // The server recycles the stream every half hour. The first reconnect keeps the pill on "live",
        // so neither the pill nor a screen reader flickers through "Connecting…" for a planned recycle.
        if (attempt > 0) setState('connecting');
        await wait(RETRY_MS[Math.min(attempt++, RETRY_MS.length - 1)]!);
      }
    })();
    return () => abort.abort();
  }, []);

  return state;
}

export function LivePill({ state }: { state: LiveState }) {
  const label = state === 'live' ? 'Live order alerts' : state === 'connecting' ? 'Connecting…' : 'Live alerts off';
  const dot = state === 'live' ? 'bg-emerald-500' : state === 'connecting' ? 'bg-amber-400' : 'bg-slate-300';
  return (
    <>
      <span
        title={state === 'off' ? 'New orders still appear within 20 seconds.' : undefined}
        className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-600"
      >
        <span className={`h-2 w-2 rounded-full ${dot} ${state === 'live' ? 'motion-safe:animate-pulse' : ''}`} />
        {label}
      </span>
      {/* Screen readers hear only the change that matters: alerts going off. */}
      <span role="status" aria-live="polite" className="sr-only">
        {state === 'off' ? 'Live order alerts are off. New orders still appear within 20 seconds.' : ''}
      </span>
    </>
  );
}
