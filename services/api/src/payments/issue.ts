import type pg from 'pg';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { refundLock, runExclusive } from '../lib/exclusive.js';
import { refundPayment } from './razorpay.js';
import { recordRefund, refundOwed, settleRefundStatus, type RefundRequest } from './refunds.js';

/** Sends one refund to Razorpay and returns its refund id. */
async function sendToRazorpay(request: RefundRequest, amount: number, reference: string): Promise<string | null> {
  // A real payment is never marked refunded without Razorpay's refund; the job retries until the
  // keys are back.
  if (config.paymentsMode !== 'razorpay') throw new Error(`payment ${request.paymentId} needs a Razorpay refund but Razorpay is not configured`);
  if (!request.providerPaymentId) throw new Error(`payment ${request.paymentId} has no provider payment id to refund`);
  return (await refundPayment(request.providerPaymentId, amount, reference)).id ?? null;
}

/**
 * Pays out what is still owed for one refund request and records it. Returns the paise refunded.
 * An admin's "Retry now" can hand the event to a second worker while the first is still talking to
 * Razorpay, so the check, the payout and the record run under one lock per payment. Whoever finds
 * the lock taken throws, and the outbox tries again once the first has written the ledger.
 */
export async function issueRefund(request: RefundRequest, send = sendToRazorpay, db: pg.Pool = pool): Promise<number> {
  const refunded = await runExclusive(
    refundLock(request.paymentId),
    async () => {
      const { reference, provider, amount } = await refundOwed(db, request);
      if (amount <= 0) {
        await settleRefundStatus(db, request.paymentId);
        return 0;
      }
      const providerRefundId = provider === 'razorpay' ? await send(request, amount, reference) : null;
      await recordRefund(db, request.paymentId, reference, amount, providerRefundId);
      return amount;
    },
    db,
  );
  if (refunded === null) throw new Error(`a refund for payment ${request.paymentId} is already running`);
  return refunded;
}
