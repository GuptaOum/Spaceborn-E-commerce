import { closeCache, connectCache } from './cache.js';
import { backfillProductEmbeddings } from './catalog/search.js';
import { config } from './config.js';
import { sendCeleryTask } from './streams/celery.js';
import { closeKafka, kafkaEnabled } from './streams/kafka.js';
import { relayOutbox } from './streams/relay.js';
import { pool } from './db/pool.js';
import { LOCKS, runExclusive } from './lib/exclusive.js';
import { drainOutbox, oncePerEvent, type OutboxRow } from './outbox.js';
import { logger } from './logger.js';
import { expireQuotes, removeOrphanFiles } from './fabrication/service.js';
import { notifyHandoverOtp, notifyJobStatus, notifyJobSubmitted, notifyOrderPlaced, notifyOrderStatus } from './notifications.js';
import { cancelUnaccepted, expireReservations } from './orders/service.js';
import type { OrderStatus } from './orders/status.js';
import { refundPayment } from './payments/razorpay.js';
import { recordRefund, refundOwed, settleRefundStatus, type RefundRequest } from './payments/refunds.js';

const POLL_MS = 3_000;
const CAD_TASK = 'spaceborn.analyze_cad_file';

async function handle(row: OutboxRow) {
  switch (row.topic) {
    case 'refund.requested': {
      const request = row.payload as unknown as RefundRequest;
      const { reference, provider, amount } = await refundOwed(pool, request);
      if (amount <= 0) {
        await settleRefundStatus(pool, request.paymentId);
        return;
      }
      let providerRefundId: string | null = null;
      if (provider === 'razorpay') {
        // A real payment is never marked refunded without Razorpay's refund; the job retries until
        // the keys are back.
        if (config.paymentsMode !== 'razorpay') throw new Error(`payment ${request.paymentId} needs a Razorpay refund but Razorpay is not configured`);
        if (!request.providerPaymentId) throw new Error(`payment ${request.paymentId} has no provider payment id to refund`);
        providerRefundId = (await refundPayment(request.providerPaymentId, amount, reference)).id ?? null;
      }
      await recordRefund(pool, request.paymentId, reference, amount, providerRefundId);
      logger.info({ orderId: request.orderId, jobId: request.jobId, amountPaise: amount }, 'refund issued');
      return;
    }
    case 'fab_job.submitted':
      await notifyJobSubmitted(row.payload.jobId as string);
      return;
    case 'fab_job.analyze': {
      if (!config.CAD_ANALYSIS_ENABLED) return;
      const files = await pool.query<{ id: string }>(
        `select f.id from fab_files f
          where f.job_id = $1 and not exists (select 1 from fab_file_analysis a where a.file_id = f.id)
          order by f.created_at`,
        [row.payload.jobId],
      );
      // A retry after a partial send repeats some tasks; the worker's upsert makes that harmless.
      for (const file of files.rows) await sendCeleryTask(CAD_TASK, [file.id], config.CELERY_CAD_QUEUE);
      return;
    }
    case 'fab_job.paid':
      await notifyJobStatus(row.payload.jobId as string, 'in_production');
      return;
    case 'fab_job.status_changed':
      await notifyJobStatus(row.payload.jobId as string, row.payload.to as string);
      return;
    case 'order.placed':
      await notifyOrderPlaced(row.payload.orderId as string, (step, fn) => oncePerEvent(pool, row.id, step, fn));
      return;
    case 'order.status_changed':
      await notifyOrderStatus(row.payload.orderId as string, row.payload.to as OrderStatus);
      return;
    case 'order.handover_otp':
      await notifyHandoverOtp(row.payload.orderId as string, String(row.payload.code ?? ''));
      return;
    default:
      logger.warn({ topic: row.topic }, 'unknown outbox topic');
  }
}

const drain = () =>
  drainOutbox(pool, handle, (row, err, giveUp) =>
    logger.error({ err, id: row.id, topic: row.topic, attempts: row.attempts + 1 }, giveUp ? 'outbox event failed permanently' : 'outbox event failed'),
  );

let running = true;
const ORPHAN_SWEEP_MS = 60 * 60_000;

// New or edited catalog products get their search vector within about a minute.
const EMBED_SWEEP_MS = 60_000;


// Kafka being down must not hold up refunds and emails, so the relay backs off on its own clock.
const RELAY_BACKOFF_MS = 30_000;
let relayPausedUntil = 0;

// ECS runs two workers. Both drain the outbox (claims are leased, so each event goes to one of
// them), but only one relays to Kafka at a time: two relays publishing side by side could put an
// order's later event on the topic before its earlier one.
async function relay(): Promise<number> {
  if (!kafkaEnabled() || Date.now() < relayPausedUntil) return 0;
  try {
    return (await runExclusive(LOCKS.relay, () => relayOutbox())) ?? 0;
  } catch (err) {
    relayPausedUntil = Date.now() + RELAY_BACKOFF_MS;
    logger.warn({ err }, 'outbox relay to kafka failed, retrying in 30s');
    return 0;
  }
}

/**
 * Runs a slow sweep on its own clock, never two at once. Embedding calls can stall on Bedrock
 * throttling, so they must not sit in the loop that sends refunds, emails and order events.
 */
function every(name: string, ms: number, task: () => Promise<number>) {
  let busy = false;
  const tick = async () => {
    if (busy || !running) return;
    busy = true;
    try {
      const n = await task();
      if (n) logger.info({ [name]: n }, `${name} sweep done`);
    } catch (err) {
      logger.error({ err }, `${name} sweep failed`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, ms);
  void tick();
  return timer;
}

async function loop() {
  await connectCache();
  logger.info(
    { payments: config.paymentsMode, mail: config.MAIL_PROVIDER, kafka: kafkaEnabled(), cad: config.CAD_ANALYSIS_ENABLED },
    'worker started',
  );
  // One worker at a time runs each sweep; the other skips that round. Two copies would delete the same
  // files twice or pay Bedrock to embed the same product twice.
  const sweeps = [
    every('orphanFiles', ORPHAN_SWEEP_MS, async () => (await runExclusive(LOCKS.orphanFiles, () => removeOrphanFiles())) ?? 0),
    every('embedded', EMBED_SWEEP_MS, async () => (await runExclusive(LOCKS.embeddings, () => backfillProductEmbeddings())) ?? 0),
  ];
  while (running) {
    try {
      const expired = await expireReservations();
      if (expired) logger.info({ expired }, 'released stock from unpaid orders');
      const expiredQuotes = await expireQuotes();
      if (expiredQuotes) logger.info({ expiredQuotes }, 'expired unaccepted fabrication quotes');
      // Reservations and quotes are claimed with skip locked, so both workers may run them; the
      // auto-cancel walks a list first, so only one worker does it per round.
      const unaccepted = (await runExclusive(LOCKS.cancelUnaccepted, () => cancelUnaccepted())) ?? 0;
      if (unaccepted) logger.info({ unaccepted }, 'cancelled paid orders no shop accepted in time');
      const processed = await drain();
      const streamed = await relay();
      if (processed === 0 && streamed === 0 && expired === 0 && expiredQuotes === 0) await new Promise((r) => setTimeout(r, POLL_MS));
    } catch (err) {
      logger.error({ err }, 'worker iteration failed');
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }
  sweeps.forEach(clearInterval);
  await closeKafka();
  await closeCache();
  await pool.end();
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    logger.info({ signal }, 'worker stopping');
    running = false;
  });
}

loop();
