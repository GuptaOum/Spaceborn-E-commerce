import { config } from './config.js';
import { pool } from './db/pool.js';
import { escapeHtml, h, otpBlock, renderHtml, sendMail } from './lib/mail.js';
import type { OrderStatus } from './orders/status.js';

const inr = (n: number | string) => `₹${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

interface OrderMailRow {
  id: string;
  order_number: number;
  status: OrderStatus;
  grand_total: string;
  eta_minutes: number;
  handover_otp: string | null;
  otp_live: boolean;
  cancel_reason: string | null;
  delivery_address: { fullName?: string; line1?: string; city?: string; pincode?: string };
  customer_email: string | null;
  customer_name: string | null;
  store_name: string;
  store_phone: string;
  vendor_email: string | null;
  items: { name: string; quantity: number; lineTotal: string }[];
}

async function loadOrder(orderId: string): Promise<OrderMailRow | null> {
  const { rows } = await pool.query<OrderMailRow>(
    `select o.id, o.order_number, o.status, o.grand_total, o.eta_minutes, o.handover_otp,
            (o.handover_otp_expires_at > now()) as otp_live, o.cancel_reason, o.delivery_address,
            case when u.email_verified then u.email end as customer_email, coalesce(u.full_name, o.delivery_address->>'fullName') as customer_name,
            s.name as store_name, s.phone as store_phone, case when v.email_verified then v.email end as vendor_email,
            coalesce((select json_agg(json_build_object('name', oi.name, 'quantity', oi.quantity, 'lineTotal', oi.line_total) order by oi.name)
               from order_items oi where oi.order_id = o.id), '[]'::json) as items
       from orders o
       join users u on u.id = o.customer_id
       join stores s on s.id = o.store_id
       join users v on v.id = s.owner_id
      where o.id = $1`,
    [orderId],
  );
  return rows[0] ?? null;
}

const itemLines = (o: OrderMailRow) => o.items.map((i) => `${i.quantity} × ${i.name} — ${inr(i.lineTotal)}`);
const itemLinesHtml = (o: OrderMailRow) => itemLines(o).map(escapeHtml).join('<br>');

/** Runs a named step of the job; the worker passes one that skips steps already done (oncePerEvent). */
export type Step = (name: string, fn: () => Promise<void>) => Promise<void>;
const always: Step = (_name, fn) => fn();

export async function notifyOrderPlaced(orderId: string, step: Step = always) {
  const o = await loadOrder(orderId);
  if (!o) return;
  const ordersUrl = `${config.PUBLIC_ORIGIN}/orders`;

  if (o.customer_email) {
    const lines = [
      h`Hi ${o.customer_name ?? 'there'}, your order <b>#${o.order_number}</b> is confirmed and <b>${o.store_name}</b> is packing it now.`,
      h`Estimated delivery: <b>~${o.eta_minutes} minutes</b>. Total paid: <b>${inr(o.grand_total)}</b>.`,
      'When the delivery reaches you, we will send a 4-digit code to confirm the handover. Share it only once the parcel is in your hands.',
      `Items:<br>${itemLinesHtml(o)}`,
    ];
    await step('customer_email', () => sendMail({
      to: o.customer_email!,
      template: 'order_placed_customer',
      subject: `Order #${o.order_number} confirmed`,
      text: [
        `Your Spaceborn order #${o.order_number} is confirmed. ${o.store_name} is packing it now.`,
        `ETA ~${o.eta_minutes} min. Total ${inr(o.grand_total)}.`,
        'A 4-digit handover code will be sent to you when the delivery reaches you.',
        '',
        ...itemLines(o).map((l) => l.replace(' × ', 'x ')),
        '',
        `Track: ${ordersUrl}`,
      ].join('\n'),
      html: renderHtml('Order confirmed', lines, { label: 'Track your order', href: ordersUrl }),
    }));
  }

  if (o.vendor_email) {
    const a = o.delivery_address;
    const lines = [
      h`New paid order <b>#${o.order_number}</b> worth <b>${inr(o.grand_total)}</b>. Accept it in the vendor hub to start packing.`,
      h`Deliver to: ${[a.fullName, a.line1, a.city, a.pincode].filter(Boolean).join(', ')}`,
      `Items:<br>${itemLinesHtml(o)}`,
    ];
    await step('vendor_email', () => sendMail({
      to: o.vendor_email!,
      template: 'order_placed_vendor',
      subject: `New order #${o.order_number} · ${inr(o.grand_total)}`,
      text: [`New paid order #${o.order_number} (${inr(o.grand_total)}).`, ...itemLines(o), `Open: ${config.VENDOR_ORIGIN}`].join('\n'),
      html: renderHtml('New order to pack', lines, { label: 'Open vendor hub', href: config.VENDOR_ORIGIN }),
    }));
  }
}

const STATUS_COPY: Partial<Record<OrderStatus, { subject: string; body: string }>> = {
  accepted: { subject: 'is being packed', body: 'The store accepted your order and is packing it now.' },
  out_for_delivery: {
    subject: 'is out for delivery',
    body: 'Your order is on its way. When it reaches you, we will send a 4-digit code to confirm the handover.',
  },
  delivered: { subject: 'was delivered', body: 'Your order has been delivered. Thanks for shopping with Spaceborn!' },
  cancelled: { subject: 'was cancelled', body: 'Your order was cancelled. If you already paid, the refund is on its way (5-7 working days).' },
};

export async function notifyOrderStatus(orderId: string, to: OrderStatus) {
  const copy = STATUS_COPY[to];
  if (!copy) return;
  const o = await loadOrder(orderId);
  if (!o?.customer_email) return;
  const lines = [h`Hi ${o.customer_name ?? 'there'}, order <b>#${o.order_number}</b> from ${o.store_name} ${copy.subject}.`, copy.body];
  if (to === 'cancelled' && o.cancel_reason) lines.push(h`Reason: ${o.cancel_reason}`);
  await sendMail({
    to: o.customer_email,
    template: `order_${to}`,
    subject: `Order #${o.order_number} ${copy.subject}`,
    text: `Order #${o.order_number} ${copy.subject}. ${copy.body}`,
    html: renderHtml(`Order #${o.order_number} ${copy.subject}`, lines, { label: 'View order', href: `${config.PUBLIC_ORIGIN}/orders` }),
  });
}

// Sent when the vendor at the door asks for the code. The payload carries the code that was
// current at enqueue time; a later mint or a burnt code makes this job a no-op.
export async function notifyHandoverOtp(orderId: string, code: string) {
  const o = await loadOrder(orderId);
  if (!o?.customer_email || !o.handover_otp || o.status !== 'out_for_delivery' || !o.otp_live) return;
  if (o.handover_otp !== code) return;
  const ordersUrl = `${config.PUBLIC_ORIGIN}/orders`;
  const lines = [
    h`Hi ${o.customer_name ?? 'there'}, your delivery for order <b>#${o.order_number}</b> has arrived.`,
    'Read this code to the person handing over your parcel, only once it is in your hands:',
    otpBlock(o.handover_otp),
    'It works for this order only and expires in a few minutes. Nobody from Spaceborn will ask for it by phone.',
  ];
  await sendMail({
    to: o.customer_email,
    template: 'order_handover_otp',
    // The code stays out of the subject: it shows in lock-screen previews.
    subject: `Order #${o.order_number}: your delivery code`,
    text: [
      `Your delivery for order #${o.order_number} has arrived.`,
      `Delivery code (read it to the person at your door, once the parcel is in your hands): ${o.handover_otp}`,
      'It works for this order only and expires in a few minutes.',
      `View order: ${ordersUrl}`,
    ].join('\n'),
    html: renderHtml('Your delivery code', lines, { label: 'View order', href: ordersUrl }),
  });
}

interface JobMailRow {
  job_number: number;
  status: string;
  kind: string;
  quote_amount: string | null;
  customer_email: string | null;
  customer_name: string | null;
  store_name: string;
  vendor_email: string | null;
}

async function loadJob(jobId: string) {
  const { rows } = await pool.query<JobMailRow>(
    `select j.job_number, j.status, l.kind, j.quote_amount, case when u.email_verified then u.email end as customer_email, u.full_name as customer_name,
            s.name as store_name, case when v.email_verified then v.email end as vendor_email
       from fab_jobs j
       join service_listings l on l.id = j.listing_id
       join users u on u.id = j.customer_id
       join stores s on s.id = j.store_id
       join users v on v.id = s.owner_id
      where j.id = $1`,
    [jobId],
  );
  return rows[0] ?? null;
}

const kindLabel = (k: string) => (k === 'cnc' ? 'CNC machining' : '3D printing');

export async function notifyJobSubmitted(jobId: string) {
  const j = await loadJob(jobId);
  if (!j?.vendor_email) return;
  await sendMail({
    to: j.vendor_email,
    template: 'job_submitted',
    subject: `New ${kindLabel(j.kind)} request #${j.job_number}`,
    text: `A customer requested a ${kindLabel(j.kind)} quote (#${j.job_number}). Review the files and send a quote: ${config.VENDOR_ORIGIN}`,
    html: renderHtml('New fabrication request', [h`Job <b>#${j.job_number}</b> (${kindLabel(j.kind)}) is waiting for your quote.`], {
      label: 'Quote in vendor hub',
      href: config.VENDOR_ORIGIN,
    }),
  });
}

export async function notifyJobStatus(jobId: string, to: string) {
  const j = await loadJob(jobId);
  if (!j?.customer_email) return;
  const copy: Record<string, string> = {
    quoted: `${j.store_name} quoted ${j.quote_amount ? inr(j.quote_amount) : 'a price'} for your ${kindLabel(j.kind)} job. Accept it within 48 hours to start production.`,
    in_production: `${j.store_name} has started producing your part.`,
    ready: 'Your part is ready and will be dispatched shortly.',
    out_for_delivery: 'Your part is out for delivery.',
    delivered: 'Your part has been delivered. Thanks for building with Spaceborn!',
    declined: `${j.store_name} could not take this job. You can request a quote from another maker.`,
    cancelled: 'Your fabrication job was cancelled. Any payment will be refunded.',
  };
  const body = copy[to];
  if (!body) return;
  await sendMail({
    to: j.customer_email,
    template: `job_${to}`,
    subject: `Fabrication job #${j.job_number}: ${to.replace(/_/g, ' ')}`,
    text: `${body}\n${config.PUBLIC_ORIGIN}/fabrication`,
    html: renderHtml(`Job #${j.job_number} update`, [h`Hi ${j.customer_name ?? 'there'},`, escapeHtml(body)], {
      label: 'View job',
      href: `${config.PUBLIC_ORIGIN}/fabrication`,
    }),
  });
}
