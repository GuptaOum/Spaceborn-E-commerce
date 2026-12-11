import type { Db } from '../db/pool.js';

// A second capture against an already paid provider order (two tabs, two payments) is refunded
// whole under its own reference. Those refunds return money that was never the order's, so they
// stay out of the order's ledger: a later cancellation still refunds the order in full.
const DUPLICATE_PREFIX = 'duplicate:';
const ORDER_REFUNDS = `select sum(r.amount_paise) from payment_refunds r where r.payment_id = p.id and r.reference not like '${DUPLICATE_PREFIX}%'`;

// A payment is refunded once the ledger adds up to what was paid. A partly refunded payment goes
// back to captured so the admin's "refunds pending" count only shows refunds that are still owed.
export async function settleRefundStatus(db: Db, paymentId: string) {
  await db.query(
    `update payments p set status = case
         when coalesce((${ORDER_REFUNDS}), 0) >= p.amount_paise then 'refunded'
         else 'captured' end::payment_status
      where p.id = $1 and p.status in ('captured', 'refund_pending')`,
    [paymentId],
  );
}

export interface RefundRequest {
  paymentId: string;
  orderId?: string;
  jobId?: string;
  providerPaymentId: string | null;
  amountPaise: number;
  /** A second capture for an already paid order; providerPaymentId is that second payment. */
  duplicate?: boolean;
}

export const refundReference = (request: RefundRequest) =>
  request.duplicate ? `${DUPLICATE_PREFIX}${request.providerPaymentId}` : (request.orderId ?? request.jobId)!;

// What is still owed for one refund request: never more than was paid minus what went back already.
export async function refundOwed(db: Db, request: RefundRequest) {
  const reference = refundReference(request);
  const { rows } = await db.query<{ status: string; provider: string; amount_paise: number; refunded: number; done: boolean }>(
    `select p.status, p.provider, p.amount_paise,
            coalesce((${ORDER_REFUNDS}), 0)::bigint as refunded,
            exists(select 1 from payment_refunds r where r.payment_id = p.id and r.reference = $2) as done
       from payments p where p.id = $1`,
    [request.paymentId, reference],
  );
  const payment = rows[0];
  // The provider that took the money returns it, whatever mode the stack runs in today.
  const provider = payment?.provider ?? 'mock';
  if (!payment || payment.done) return { reference, provider, amount: 0 };
  if (request.duplicate) return { reference, provider, amount: Number(request.amountPaise) };
  if (payment.status === 'created' || payment.status === 'failed') return { reference, provider, amount: 0 };
  const remaining = Number(payment.amount_paise) - Number(payment.refunded);
  return { reference, provider, amount: Math.max(0, Math.min(Number(request.amountPaise), remaining)) };
}

export async function recordRefund(db: Db, paymentId: string, reference: string, amount: number, providerRefundId: string | null) {
  await db.query(
    `insert into payment_refunds (payment_id, reference, amount_paise, provider_refund_id)
     values ($1, $2, $3, $4) on conflict (payment_id, reference) do nothing`,
    [paymentId, reference, amount, providerRefundId],
  );
  await settleRefundStatus(db, paymentId);
}
