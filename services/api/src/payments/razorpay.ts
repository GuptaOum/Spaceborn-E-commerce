import Razorpay from 'razorpay';
import { config } from '../config.js';

let client: Razorpay | null = null;

/** The SDK sets no timeout of its own, and a hung call would hold up the worker's whole queue. */
const TIMEOUT_MS = 20_000;

async function inTime<T>(call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Razorpay did not answer in time')), TIMEOUT_MS);
  });
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}

function razorpay(): Razorpay {
  if (!config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET) throw new Error('Razorpay is not configured');
  client ??= new Razorpay({ key_id: config.RAZORPAY_KEY_ID, key_secret: config.RAZORPAY_KEY_SECRET });
  return client;
}

export async function createProviderOrder(orderId: string, amountPaise: number) {
  const order = await inTime(razorpay().orders.create({
    amount: amountPaise,
    currency: 'INR',
    receipt: orderId,
    // Capture as soon as the payment is authorised, so a paid order never sits authorised-only.
    payment_capture: true,
    notes: { orderId },
  }));
  return { providerOrderId: order.id };
}

/**
 * The SDK cannot attach an Idempotency-Key header, and the worker calls this before it can durably
 * record success, so a timeout after Razorpay accepted the refund would refund again on retry.
 * Ask Razorpay what it already has for this payment first. One payment can carry several refunds
 * (one per delivery of a split checkout) and two deliveries can cost the same, so the match is the
 * order or job reference written into the refund notes, never the amount.
 */
export async function refundPayment(paymentId: string, amountPaise: number, reference: string) {
  const existing = await inTime(razorpay().payments.fetchMultipleRefund(paymentId));
  const already = existing?.items?.find((r) => {
    const notes = (r as { notes?: Record<string, unknown> }).notes;
    return notes?.reference === reference || notes?.orderId === reference;
  });
  if (already) return already;
  return inTime(razorpay().payments.refund(paymentId, { amount: amountPaise, notes: { reference, orderId: reference } }));
}
