import crypto from 'node:crypto';
import type pg from 'pg';
import { config } from '../config.js';
import { and, asc, eq, inArray, lt, ne, or, sql } from 'drizzle-orm';
import { asActor, asSystem, SYSTEM, withActor } from '../db/actor.js';
import { ormFor } from '../db/orm.js';
import { pool, withTransaction, type Db } from '../db/pool.js';
import { checkouts, orderItems, orders, orderStatusHistory, payments, stores } from '../db/schema.js';
import { conflict, forbidden, HttpError, notFound, unprocessable } from '../errors.js';
import { logger } from '../logger.js';
import { bumpCatalog } from '../cache.js';
import { enqueue } from '../outbox.js';
import { markFabPaid } from '../fabrication/service.js';
import { createProviderOrder } from '../payments/razorpay.js';
import { allocateNearest, availabilityNearby, classifyShortfall, rankStores, type StoreSlice } from './fulfilment.js';
import { deliveryFee, etaMinutes, MAX_ITEMS_PER_LINE, MAX_OPEN_CHECKOUTS, PLATFORM_FEE, RESERVATION_MINUTES, toPaise } from './pricing.js';
import { canTransition, HOLDS_STOCK, PAID_STATUSES, type Actor, type OrderStatus } from './status.js';
import { publishTracking } from './tracking.js';

export interface DeliveryAddress {
  fullName: string;
  phone: string;
  line1: string;
  line2?: string;
  landmark?: string;
  city: string;
  pincode: string;
  latitude: number;
  longitude: number;
}

export interface PlaceOrderInput {
  customerId: string;
  idempotencyKey: string;
  items: { productId: string; quantity: number }[];
  address: DeliveryAddress;
  /** The total on the customer's Pay button. The order is refused if it would cost anything else. */
  expectedTotal?: number;
}

export interface ActorContext {
  role: Actor;
  uid: string | null;
  storeId?: string | null;
}

class IdempotentReplay extends Error {}

const ORDER_SELECT = `
  select o.id, o.order_number as "orderNumber", o.status, o.customer_id as "customerId",
         o.store_id as "storeId", s.name as "storeName", s.phone as "storePhone",
         o.items_total as "itemsTotal", o.delivery_fee as "deliveryFee", o.platform_fee as "platformFee",
         o.grand_total as "grandTotal", o.delivery_address as "deliveryAddress", o.distance_km as "distanceKm",
         o.eta_minutes as "etaMinutes",
         case when o.handover_otp_expires_at > now() then o.handover_otp end as "handoverOtp",
         o.handover_otp_sent_at as "handoverOtpSentAt", o.handover_otp_expires_at as "handoverOtpExpiresAt",
         o.reserved_until as "reservedUntil",
         o.cancel_reason as "cancelReason", o.placed_at as "placedAt", o.accepted_at as "acceptedAt",
         o.delivered_at as "deliveredAt", o.created_at as "createdAt", o.checkout_id as "checkoutId",
         p.status as "paymentStatus",
         coalesce((
           select json_agg(json_build_object(
             'productId', oi.product_id, 'name', oi.name, 'sku', oi.sku, 'imageUrl', oi.image_url,
             'unitPrice', oi.unit_price, 'quantity', oi.quantity, 'lineTotal', oi.line_total
           ) order by oi.name)
           from order_items oi where oi.order_id = o.id
         ), '[]'::json) as items
    from orders o
    join stores s on s.id = o.store_id
    left join payments p on p.order_id = o.id or (o.checkout_id is not null and p.checkout_id = o.checkout_id)`;

export type OrderView = Record<string, unknown> & { id: string; status: OrderStatus; handoverOtp?: string };

const withoutOtp = (order: OrderView): OrderView => {
  const { handoverOtp: _otp, ...rest } = order;
  return rest as OrderView;
};

// Customers buy from the platform, not from a shop: the shop behind a delivery stays private.
const withoutStore = (order: OrderView): OrderView => {
  const { storeId: _id, storeName: _name, storePhone: _phone, ...rest } = order;
  return rest as OrderView;
};

export async function getOrder(db: Db, orderId: string, viewer: ActorContext): Promise<OrderView> {
  // A read on the shared pool runs under the viewer's identity, so row-level security also keeps
  // other people's orders out. Inside a caller's transaction, the caller set it already.
  if (db === pool) return withActor(viewer, (c) => getOrderAs(c, orderId, viewer));
  return getOrderAs(db, orderId, viewer);
}

async function getOrderAs(db: Db, orderId: string, viewer: ActorContext): Promise<OrderView> {
  const { rows } = await db.query<OrderView>(`${ORDER_SELECT} where o.id = $1`, [orderId]);
  const order = rows[0];
  if (!order || !canView(order, viewer)) throw notFound('Order not found');

  const history = await ormFor(db)
    .select({
      from: orderStatusHistory.fromStatus,
      to: orderStatusHistory.toStatus,
      actorRole: orderStatusHistory.actorRole,
      note: orderStatusHistory.note,
      at: orderStatusHistory.createdAt,
    })
    .from(orderStatusHistory)
    .where(eq(orderStatusHistory.orderId, orderId))
    .orderBy(asc(orderStatusHistory.createdAt));
  const view = { ...order, history };
  return viewer.role === 'customer' ? withoutStore(view) : withoutOtp(view);
}

function canView(order: OrderView, viewer: ActorContext) {
  if (viewer.role === 'admin' || viewer.role === 'system') return true;
  if (viewer.role === 'vendor') return order.storeId === viewer.storeId;
  return order.customerId === viewer.uid;
}

export async function listCustomerOrders(customerId: string, limit: number, offset = 0) {
  // A split checkout is shown as one purchase, so every delivery of a listed checkout comes along
  // even when the page limit would have cut the group in half. The next page may repeat a sibling;
  // the client keeps one copy per order id.
  const { rows } = await withActor({ role: 'customer', uid: customerId }, (c) => c.query<OrderView>(
    `with page as (
       select id, checkout_id from orders where customer_id = $1 order by created_at desc, id desc limit $2 offset $3
     )
     ${ORDER_SELECT}
      where o.customer_id = $1
        and (o.id in (select id from page)
             or o.checkout_id in (select checkout_id from page where checkout_id is not null))
      order by o.created_at desc, o.id desc`,
    [customerId, limit, offset],
  ));
  return rows.map(withoutStore);
}

export async function listStoreOrders(storeId: string, statuses: OrderStatus[] | null, limit: number, offset = 0) {
  const { rows } = await withActor({ role: 'vendor', uid: null, storeId }, (c) => c.query<OrderView>(
    `${ORDER_SELECT}
      where o.store_id = $1 and o.status <> 'pending_payment' and ($2::order_status[] is null or o.status = any($2))
      order by o.created_at desc, o.id desc limit $3 offset $4`,
    [storeId, statuses, limit, offset],
  ));
  return rows.map(withoutOtp);
}

/** `cities` is an admin's region list (see cityKey); null means every city. */
export async function listAllOrders(statuses: OrderStatus[] | null, limit: number, cities: string[] | null = null, offset = 0) {
  const { rows } = await withActor({ role: 'admin', uid: null }, (c) => c.query<OrderView>(
    `${ORDER_SELECT}
      where ($1::order_status[] is null or o.status = any($1))
        and ($3::text[] is null or sb_city_key(s.city) = any($3))
      order by o.created_at desc, o.id desc limit $2 offset $4`,
    [statuses, limit, cities, offset],
  ));
  return rows.map(withoutOtp);
}

/** The city an order's store sits in, or null when the order does not exist. */
export async function orderCity(orderId: string): Promise<string | null> {
  const [row] = await asSystem((c) => ormFor(c)
    .select({ city: stores.city })
    .from(orders)
    .innerJoin(stores, eq(stores.id, orders.storeId))
    .where(eq(orders.id, orderId)));
  return row?.city ?? null;
}

async function recordStatus(db: Db, orderId: string, from: OrderStatus | null, to: OrderStatus, actor: ActorContext, note?: string) {
  await ormFor(db)
    .insert(orderStatusHistory)
    .values({ orderId, fromStatus: from, toStatus: to, actorId: actor.uid, actorRole: actor.role, note: note ?? null });
}

async function releaseStock(db: Db, orderId: string) {
  await db.query(
    `update inventory i set stock = i.stock + oi.quantity
       from order_items oi join orders o on o.id = oi.order_id
      where oi.order_id = $1 and i.store_id = o.store_id and i.product_id = oi.product_id`,
    [orderId],
  );
}

function mergeLines(items: PlaceOrderInput['items']) {
  const quantities = new Map<string, number>();
  for (const { productId, quantity } of items) {
    quantities.set(productId, (quantities.get(productId) ?? 0) + quantity);
  }
  for (const [productId, quantity] of quantities) {
    if (quantity > MAX_ITEMS_PER_LINE) {
      throw unprocessable('quantity_limit', `You can order at most ${MAX_ITEMS_PER_LINE} of one item`, { productId });
    }
  }
  return quantities;
}

export async function checkoutPayload(orderId: string, customerId: string) {
  const order = await getOrder(pool, orderId, { role: 'customer', uid: customerId });
  const [payment] = await withActor({ role: 'customer', uid: customerId }, (c) => ormFor(c)
    .select({
      provider: payments.provider,
      providerOrderId: payments.providerOrderId,
      amountPaise: payments.amountPaise,
      status: payments.status,
    })
    .from(payments)
    .where(
      or(
        eq(payments.orderId, orderId),
        eq(payments.checkoutId, sql`(select ${orders.checkoutId} from ${orders} where ${orders.id} = ${orderId})`),
      ),
    ));
  return {
    order,
    payment: payment && {
      ...payment,
      currency: 'INR',
      keyId: payment.provider === 'razorpay' ? config.RAZORPAY_KEY_ID : null,
    },
  };
}

async function writeSplit(c: Db, slices: StoreSlice[], input: PlaceOrderInput) {
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const locked = [...slices].sort((a, b) => a.storeId.localeCompare(b.storeId));
  for (const slice of locked) {
    const store = await c.query(
      `select id from stores where id = $1 and status = 'approved' and is_online for share`,
      [slice.storeId],
    );
    if (!store.rows[0]) throw unprocessable('store_unavailable', 'A store near you just stopped taking orders. Please try again.');
    const productIds = slice.lines.map((line) => line.productId);
    // Re-read stock, listing and price under the row lock. The allocation ran without locks, so a
    // vendor may have unlisted or repriced in between; a 409 sends the caller back to allocate
    // with the fresh rows rather than charging a price the customer never saw.
    const inventory = await c.query<{ product_id: string; stock: number; price: string; sellable: boolean }>(
      `select i.product_id, i.stock, i.price, (i.is_listed and p.is_active) as sellable
         from inventory i join products p on p.id = i.product_id
        where i.store_id = $1 and i.product_id = any($2::uuid[])
        order by i.product_id
        for update of i`,
      [slice.storeId, productIds],
    );
    const rows = new Map(inventory.rows.map((row) => [row.product_id, row]));
    for (const line of slice.lines) {
      const row = rows.get(line.productId);
      if (!row || !row.sellable || row.stock < line.quantity) {
        throw conflict('Some items in your cart are no longer available');
      }
      if (Number(row.price) !== line.unitPrice) {
        throw conflict('A price changed while you were checking out', { code: 'price_changed' });
      }
    }
    await c.query(
      `update inventory i set stock = i.stock - x.qty
         from unnest($2::uuid[], $3::int[]) as x(product_id, qty)
        where i.store_id = $1 and i.product_id = x.product_id`,
      [slice.storeId, productIds, slice.lines.map((line) => line.quantity)],
    );
  }

  let itemsTotal = 0;
  let deliverySum = 0;
  const parts = slices.map((slice) => {
    const items = round2(slice.lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0));
    const fee = deliveryFee(items, slice.distanceKm);
    itemsTotal += items;
    deliverySum += fee;
    return { slice, items, fee };
  });
  const grandTotal = round2(itemsTotal + deliverySum + PLATFORM_FEE);
  if (input.expectedTotal !== undefined && toPaise(input.expectedTotal) !== toPaise(grandTotal)) {
    // Its own code, so placeOrder does not allocate again: that would only reach this total again.
    throw new HttpError(409, 'price_changed', `The total is now ₹${grandTotal.toFixed(2)}. Check it and place the order again.`, { grandTotal });
  }
  // Two in-flight requests with the same key both get here; the unique key lets the loser replay.
  const [checkout] = await ormFor(c)
    .insert(checkouts)
    .values({
      customerId: input.customerId,
      idempotencyKey: input.idempotencyKey,
      itemsTotal: round2(itemsTotal),
      deliveryFee: round2(deliverySum),
      platformFee: PLATFORM_FEE,
      grandTotal,
      deliveryAddress: input.address,
    })
    .onConflictDoNothing({ target: [checkouts.customerId, checkouts.idempotencyKey] })
    .returning({ id: checkouts.id });
  const checkoutId = checkout?.id;
  if (!checkoutId) throw new IdempotentReplay();
  let firstId = '';
  for (const [index, part] of parts.entries()) {
    // The platform fee is charged once per checkout and booked on the first delivery, so the
    // per-order totals add up to the payment and a refund of every delivery returns all of it.
    const platformFee = index === 0 ? PLATFORM_FEE : 0;
    const inserted = await c.query<{ id: string }>(
      `insert into orders (customer_id, store_id, checkout_id, items_total, delivery_fee, platform_fee, grand_total,
                           delivery_address, delivery_lat, delivery_lng, distance_km, eta_minutes,
                           reserved_until, idempotency_key)
       values ($1, $2, $3, $4, $5, $14, $6, $7, $8, $9, $10, $11, now() + make_interval(mins => $12), $13)
       returning id`,
      [
        input.customerId,
        part.slice.storeId,
        checkoutId,
        part.items,
        part.fee,
        round2(part.items + part.fee + platformFee),
        JSON.stringify(input.address),
        input.address.latitude,
        input.address.longitude,
        Math.round(part.slice.distanceKm * 100) / 100,
        etaMinutes(part.slice.prepMinutes, part.slice.distanceKm),
        RESERVATION_MINUTES,
        `${input.idempotencyKey}:${index + 1}`,
        platformFee,
      ],
    );
    const id = inserted.rows[0]!.id;
    if (!firstId) firstId = id;
    const lines = part.slice.lines;
    await c.query(
      `insert into order_items (order_id, product_id, name, sku, image_url, unit_price, quantity, line_total)
       select $1, x.product_id, x.name, x.sku, x.image_url, x.unit_price, x.quantity, x.unit_price * x.quantity
         from unnest($2::uuid[], $3::text[], $4::text[], $5::text[], $6::numeric[], $7::int[])
           as x(product_id, name, sku, image_url, unit_price, quantity)`,
      [
        id,
        lines.map((line) => line.productId),
        lines.map((line) => line.name),
        lines.map((line) => line.sku),
        lines.map((line) => line.imageUrl),
        lines.map((line) => line.unitPrice),
        lines.map((line) => line.quantity),
      ],
    );
    await recordStatus(c, id, null, 'pending_payment', { role: 'customer', uid: input.customerId });
  }
  return { orderId: firstId, grandTotal, checkoutId };
}

const sameAddress = (a: DeliveryAddress, b: DeliveryAddress) =>
  a.fullName === b.fullName &&
  a.phone === b.phone &&
  a.line1 === b.line1 &&
  (a.line2 ?? '') === (b.line2 ?? '') &&
  (a.landmark ?? '') === (b.landmark ?? '') &&
  a.city === b.city &&
  a.pincode === b.pincode &&
  Number(a.latitude) === Number(b.latitude) &&
  Number(a.longitude) === Number(b.longitude);

// A key stands for one cart sent to one address. Replaying it with a different body would hand back
// a payment for the old checkout, so the caller is refused and must start again with a new key.
async function findByKey(input: PlaceOrderInput, quantities: Map<string, number>): Promise<string | null> {
  return withActor({ role: 'customer', uid: input.customerId }, (c) => findByKeyAs(ormFor(c), input, quantities));
}

async function findByKeyAs(orm: ReturnType<typeof ormFor>, input: PlaceOrderInput, quantities: Map<string, number>): Promise<string | null> {
  const [first] = await orm
    .select({ id: orders.id, checkoutId: orders.checkoutId, deliveryAddress: orders.deliveryAddress })
    .from(orders)
    .leftJoin(checkouts, eq(checkouts.id, orders.checkoutId))
    .where(
      and(
        eq(orders.customerId, input.customerId),
        or(eq(orders.idempotencyKey, input.idempotencyKey), eq(checkouts.idempotencyKey, input.idempotencyKey)),
      ),
    )
    .orderBy(asc(orders.createdAt), sql`length(${orders.idempotencyKey})`, asc(orders.idempotencyKey))
    .limit(1);
  if (!first) return null;
  const lines = await orm
    .select({ productId: orderItems.productId, quantity: sql<number>`sum(${orderItems.quantity})::int` })
    .from(orders)
    .innerJoin(orderItems, eq(orderItems.orderId, orders.id))
    .where(first.checkoutId ? or(eq(orders.id, first.id), eq(orders.checkoutId, first.checkoutId)) : eq(orders.id, first.id))
    .groupBy(orderItems.productId);
  const sameCart = lines.length === quantities.size && lines.every((row) => quantities.get(row.productId) === row.quantity);
  if (!sameCart || !sameAddress(first.deliveryAddress as DeliveryAddress, input.address)) {
    throw conflict('Your cart or address changed after this checkout started. Place the order again.', {
      code: 'idempotency_mismatch',
    });
  }
  return first.id;
}

export async function placeOrder(input: PlaceOrderInput) {
  const quantities = mergeLines(input.items);
  const productIds = [...quantities.keys()];

  const existingId = await findByKey(input, quantities);
  if (existingId) return checkoutPayload(existingId, input.customerId);

  let orderId: string;
  let grandTotal: number;
  let checkoutId: string | null = null;
  try {
    ({ orderId, grandTotal, checkoutId } = await withActor({ role: 'customer', uid: input.customerId }, async (c) => {
      // Serialise one customer's placements so the open-checkout count below cannot be raced.
      await c.query(`select pg_advisory_xact_lock(hashtext('checkout'), hashtext($1))`, [input.customerId]);
      const open = await c.query<{ n: number }>(
        `select count(distinct coalesce(checkout_id, id))::int as n from orders
          where customer_id = $1 and status = 'pending_payment' and reserved_until > now()`,
        [input.customerId],
      );
      if (open.rows[0]!.n >= MAX_OPEN_CHECKOUTS) {
        throw conflict('Finish paying for or cancel an open checkout before starting another.', { code: 'too_many_open_checkouts' });
      }
      // Always fill from the nearest shops first, even when one farther shop could cover the
      // whole cart. The customer bought the pooled stock; leftover units at a closer shop sell.
      // A savepoint lets a lost race (stock sold, shop went offline, price changed) roll back and
      // allocate again from the rows as they are now.
      const ranked = await rankStores(c, input.address.latitude, input.address.longitude, quantities);
      if (!ranked.length) throw unprocessable('unserviceable', 'No store delivers to your location yet');

      let placed: { orderId: string; grandTotal: number; checkoutId: string | null } | undefined;
      let lastShort: { productId: string; available: number }[] = [];
      const ATTEMPTS = 3;
      for (let n = 0; n < ATTEMPTS && !placed; n++) {
        const alloc = await allocateNearest(c, input.address.latitude, input.address.longitude, quantities);
        if (alloc.short.length || !alloc.slices.length) {
          lastShort = alloc.short;
          break;
        }
        await c.query('savepoint split');
        try {
          placed = await writeSplit(c, alloc.slices, input);
          await c.query('release savepoint split');
        } catch (err) {
          await c.query('rollback to savepoint split');
          await c.query('release savepoint split');
          const retryable = err instanceof HttpError && (err.code === 'conflict' || err.code === 'store_unavailable');
          if (!retryable || n === ATTEMPTS - 1) throw err;
        }
      }

      if (!placed) {
        const nearby = await availabilityNearby(c, input.address.latitude, input.address.longitude, productIds);
        const best = ranked[0]!;
        const offered = await c.query<{ product_id: string; stock: number }>(
          `select i.product_id, i.stock from inventory i join products p on p.id = i.product_id
            where i.store_id = $1 and i.product_id = any($2::uuid[]) and i.is_listed and p.is_active`,
          [best.storeId, productIds],
        );
        const items = classifyShortfall(quantities, new Map(offered.rows.map((r) => [r.product_id, r.stock])), nearby);
        throw conflict('Some items in your cart are not available near you', {
          code: 'partial_availability',
          items: items.map((item) => ({
            ...item,
            available: lastShort.find((s) => s.productId === item.productId)?.available ?? item.availableNearby,
          })),
        });
      }
      return placed;
    }));
  } catch (err) {
    if (err instanceof IdempotentReplay) {
      const replayId = await findByKey(input, quantities);
      if (!replayId) throw conflict('This checkout is already being processed. Please refresh your orders.');
      return checkoutPayload(replayId, input.customerId);
    }
    throw err;
  }

  void bumpCatalog();

  try {
    const amountPaise = toPaise(grandTotal);
    const providerOrderId =
      config.paymentsMode === 'razorpay' ? (await createProviderOrder(orderId, amountPaise)).providerOrderId : `mock_${orderId}`;
    await asSystem((c) => ormFor(c).insert(payments).values({
      orderId: checkoutId ? null : orderId,
      checkoutId,
      provider: config.paymentsMode,
      providerOrderId,
      amountPaise,
    }));
  } catch (err) {
    logger.error({ err, orderId, checkoutId }, 'payment initialisation failed, releasing stock');
    const related = checkoutId
      ? await asSystem((c) => ormFor(c).select({ id: orders.id }).from(orders).where(eq(orders.checkoutId, checkoutId)))
      : [{ id: orderId }];
    for (const row of related) {
      await transitionOrder({ orderId: row.id, to: 'cancelled', actor: SYSTEM, reason: 'Payment could not be started' });
    }
    throw new HttpError(502, 'payment_unavailable', 'Payments are temporarily unavailable. Please try again.');
  }

  return checkoutPayload(orderId, input.customerId);
}

const setPayment = (c: Db, id: string, status: string, providerPaymentId: string) =>
  ormFor(c).update(payments).set({ status, providerPaymentId }).where(eq(payments.id, id));

const placeOrderRow = (c: Db, id: string) =>
  ormFor(c)
    .update(orders)
    .set({ status: 'placed', placedAt: sql`now()`, reservedUntil: null })
    .where(eq(orders.id, id));

interface PaymentRow {
  payment_id: string;
  payment_status: string;
  amount_paise: number;
  provider: string;
  provider_payment_id: string | null;
}

const PAYMENT_FOR_UPDATE = `select id as payment_id, status as payment_status, amount_paise, provider, provider_payment_id
                              from payments where provider_order_id = $1 for update`;

// Razorpay can capture a second payment against a provider order that is already paid (the customer
// paid in two tabs). The first payment stays the order's; the second is refunded whole. Called with
// the payment row locked, so the verify call and the webhook for the same capture queue it once.
async function refundDuplicateCapture(
  c: pg.PoolClient,
  payment: PaymentRow,
  providerPaymentId: string,
  target: { orderId?: string | null; jobId?: string | null },
) {
  if (payment.provider !== 'razorpay' || !payment.provider_payment_id || payment.provider_payment_id === providerPaymentId) return;
  const queued = await c.query(
    `select 1 from outbox
      where topic = 'refund.requested' and payload->>'duplicate' = 'true' and payload->>'providerPaymentId' = $1
      limit 1`,
    [providerPaymentId],
  );
  if (queued.rowCount) return;
  await enqueue(c, 'refund.requested', {
    paymentId: payment.payment_id,
    ...(target.jobId ? { jobId: target.jobId } : { orderId: target.orderId ?? null }),
    providerPaymentId,
    amountPaise: Number(payment.amount_paise),
    duplicate: true,
  });
  logger.warn({ ...target, providerPaymentId }, 'second payment captured for an already paid order, refund queued');
}

export async function markPaid(providerOrderId: string, providerPaymentId: string) {
  return asSystem(async (c) => {
    const [target] = await ormFor(c)
      .select({ orderId: payments.orderId, fabJobId: payments.fabJobId, checkoutId: payments.checkoutId })
      .from(payments)
      .where(eq(payments.providerOrderId, providerOrderId));
    if (!target) throw notFound('Payment not found');
    const { orderId: targetOrderId, fabJobId, checkoutId } = target;

    if (checkoutId) {
      const orders = await c.query<{ id: string; status: string }>(
        'select id, status from orders where checkout_id = $1 order by id for update',
        [checkoutId],
      );
      const { rows: paymentRows } = await c.query<PaymentRow>(PAYMENT_FOR_UPDATE, [providerOrderId]);
      const payment = paymentRows[0]!;
      if (payment.payment_status !== 'created' && payment.payment_status !== 'failed') {
        await refundDuplicateCapture(c, payment, providerPaymentId, { orderId: orders.rows[0]?.id ?? null });
        return { orderId: orders.rows[0]?.id ?? checkoutId, alreadyProcessed: true };
      }
      const system: ActorContext = { role: 'system', uid: null };
      if (orders.rows.length > 0 && orders.rows.every((order) => order.status === 'pending_payment')) {
        await setPayment(c, payment.payment_id, 'captured', providerPaymentId);
        for (const order of orders.rows) {
          await placeOrderRow(c, order.id);
          await recordStatus(c, order.id, 'pending_payment', 'placed', system, 'Payment received');
          await enqueue(c, 'order.placed', { orderId: order.id });
        }
        return { orderId: orders.rows[0]!.id, alreadyProcessed: false };
      }
      await setPayment(c, payment.payment_id, 'refund_pending', providerPaymentId);
      await enqueue(c, 'refund.requested', {
        paymentId: payment.payment_id,
        orderId: orders.rows[0]?.id ?? null,
        providerPaymentId,
        amountPaise: payment.amount_paise,
      });
      return { orderId: orders.rows[0]?.id ?? checkoutId, alreadyProcessed: false };
    }

    // Lock the order/job before the payment, the same order cancellations use, so the two cannot deadlock.
    const parent = fabJobId
      ? await c.query('select status from fab_jobs where id = $1 for update', [fabJobId])
      : await c.query('select status from orders where id = $1 for update', [targetOrderId]);
    const { rows: paymentRows } = await c.query<PaymentRow>(PAYMENT_FOR_UPDATE, [providerOrderId]);
    // order_id is only read below the fab branch, where the payment belongs to a single order.
    const row = { ...paymentRows[0]!, order_id: targetOrderId as string, order_status: parent.rows[0]?.status };
    if (row.payment_status !== 'created' && row.payment_status !== 'failed') {
      await refundDuplicateCapture(c, row, providerPaymentId, fabJobId ? { jobId: fabJobId } : { orderId: targetOrderId });
      return { orderId: (targetOrderId ?? fabJobId) as string, alreadyProcessed: true };
    }

    if (fabJobId) {
      await markFabPaid(c, fabJobId, row.payment_id, providerPaymentId, Number(row.amount_paise));
      return { orderId: fabJobId, alreadyProcessed: false };
    }

    const system: ActorContext = { role: 'system', uid: null };

    if (row.order_status === 'pending_payment') {
      await setPayment(c, row.payment_id, 'captured', providerPaymentId);
      await placeOrderRow(c, row.order_id);
      await recordStatus(c, row.order_id, 'pending_payment', 'placed', system, 'Payment received');
      await enqueue(c, 'order.placed', { orderId: row.order_id });
      return { orderId: row.order_id as string, alreadyProcessed: false };
    }

    // Paid after the reservation expired or the order was cancelled: the stock is gone, so refund.
    await setPayment(c, row.payment_id, 'refund_pending', providerPaymentId);
    await enqueue(c, 'refund.requested', {
      paymentId: row.payment_id,
      orderId: row.order_id,
      providerPaymentId,
      amountPaise: row.amount_paise,
    });
    logger.warn({ orderId: row.order_id, status: row.order_status }, 'payment captured for inactive order, refund queued');
    return { orderId: row.order_id as string, alreadyProcessed: false };
  });
}

export async function markPaymentFailed(providerOrderId: string) {
  await asSystem((c) => ormFor(c)
    .update(payments)
    .set({ status: 'failed' })
    .where(and(eq(payments.providerOrderId, providerOrderId), eq(payments.status, 'created'))));
}

export interface TransitionInput {
  orderId: string;
  to: OrderStatus;
  actor: ActorContext;
  reason?: string;
  otp?: string;
  /** Shop or support cancelling: false when the units are damaged or missing and must not go back on sale. */
  restock?: boolean;
}

export async function transitionOrder(input: TransitionInput, db?: pg.PoolClient) {
  const run = async (c: pg.PoolClient) => {
    await asActor(c, input.actor);
    const { rows } = await c.query(
      `select o.id, o.status, o.customer_id, o.store_id, o.handover_otp, o.grand_total, o.checkout_id,
              (o.handover_otp_expires_at > now()) as otp_live,
              p.id as payment_id, p.status as payment_status, p.provider_payment_id, p.amount_paise
         from orders o
         left join payments p on p.order_id = o.id or (o.checkout_id is not null and p.checkout_id = o.checkout_id)
        where o.id = $1
        for update of o`,
      [input.orderId],
    );
    const order = rows[0];
    const { actor } = input;
    if (!order) throw notFound('Order not found');
    if (actor.role === 'customer' && order.customer_id !== actor.uid) throw notFound('Order not found');
    if (actor.role === 'vendor' && order.store_id !== actor.storeId) throw notFound('Order not found');

    const from = order.status as OrderStatus;
    if (!canTransition(from, input.to, actor.role)) {
      throw conflict(`Order cannot move from ${from} to ${input.to}`);
    }
    if (input.to === 'delivered' && actor.role === 'admin') {
      // Support closes a delivery the shop cannot (suspended, or the code flow failed at the door).
      if (!input.reason) throw unprocessable('reason_required', 'Say why support is marking this delivered');
    } else if (input.to === 'delivered') {
      // The code only exists after the vendor asked for it at the door, and it does not live long.
      if (!order.handover_otp) throw conflict('Send the delivery code to the customer first');
      if (!order.otp_live) throw conflict('The delivery code has expired. Send a new one to the customer');
      const otp = input.otp ?? '';
      const matches =
        otp.length === order.handover_otp.length && crypto.timingSafeEqual(Buffer.from(otp), Buffer.from(order.handover_otp));
      if (!matches) {
        // Committed with the rest of this transaction, then reported after commit so a rollback
        // cannot wipe the guess. Five wrong codes burn it; the vendor must send a new one.
        const burned = await c.query<{ cleared: boolean }>(
          `update orders
              set handover_otp_attempts = handover_otp_attempts + 1,
                  handover_otp = case when handover_otp_attempts + 1 >= $2 then null else handover_otp end,
                  handover_otp_expires_at = case when handover_otp_attempts + 1 >= $2 then null else handover_otp_expires_at end,
                  handover_otp_sent_at = case when handover_otp_attempts + 1 >= $2 then now() else handover_otp_sent_at end
            where id = $1
            returning (handover_otp is null) as cleared`,
          [order.id, HANDOVER_OTP_MAX_ATTEMPTS],
        );
        return { kind: 'mismatch' as const, cleared: burned.rows[0]?.cleared === true };
      }
    }
    if (input.to === 'cancelled' && (actor.role === 'vendor' || actor.role === 'admin') && !input.reason) {
      throw unprocessable('reason_required', 'A cancellation reason is required');
    }

    const keepOffShelf = input.restock === false && input.to === 'cancelled' && (actor.role === 'vendor' || actor.role === 'admin');
    if (HOLDS_STOCK.includes(from) && (input.to === 'cancelled' || input.to === 'expired') && !keepOffShelf) {
      await releaseStock(c, order.id);
    }

    await c.query(
      `update orders set status = $2::order_status,
              accepted_at = case when $2::order_status = 'accepted' then now() else accepted_at end,
              delivered_at = case when $2::order_status = 'delivered' then now() else delivered_at end,
              cancel_reason = case when $2::order_status in ('cancelled', 'expired') then $3 else cancel_reason end,
              reserved_until = case when $2::order_status in ('cancelled', 'expired') then null else reserved_until end
        where id = $1`,
      [order.id, input.to, input.reason ?? null],
    );
    await recordStatus(c, order.id, from, input.to, actor, input.reason);

    // Each order refunds exactly what it was charged. For a split checkout the platform fee sits on
    // the first delivery, so the parts add up to the payment and the worker's ledger stops a
    // second delivery from refunding the whole payment again.
    if (
      input.to === 'cancelled' &&
      PAID_STATUSES.includes(from) &&
      (order.payment_status === 'captured' || order.payment_status === 'refund_pending')
    ) {
      await ormFor(c)
        .update(payments)
        .set({ status: 'refund_pending' })
        .where(and(eq(payments.id, order.payment_id), eq(payments.status, 'captured')));
      await enqueue(c, 'refund.requested', {
        paymentId: order.payment_id,
        orderId: order.id,
        providerPaymentId: order.provider_payment_id,
        amountPaise: toPaise(Number(order.grand_total)),
      });
    }
    await enqueue(c, 'order.status_changed', { orderId: order.id, from, to: input.to });
    return { kind: 'ok' as const, id: order.id as string };
  };

  // run names the actor itself, first thing in the transaction.
  const result = db ? await run(db) : await withTransaction(run);
  if (result.kind === 'mismatch') {
    throw forbidden(
      result.cleared
        ? 'Too many wrong codes. That code is no longer valid. Send a new one to the customer.'
        : 'Handover code does not match',
    );
  }
  if (input.to === 'cancelled' || input.to === 'expired') void bumpCatalog();
  // Best effort nudge to any open tracking stream. The stream also polls, so a lost nudge only delays.
  void publishTracking(result.id, { type: 'status', status: input.to }).catch(() => undefined);
  return getOrder(db ?? pool, result.id, input.actor);
}

export const HANDOVER_OTP_TTL_MINUTES = 10;
export const HANDOVER_OTP_RESEND_SECONDS = 45;
export const HANDOVER_OTP_MAX_ATTEMPTS = 5;
export const HANDOVER_OTP_MAX_MINTS = 3;
export const HANDOVER_OTP_BURN_WAIT_SECONDS = 15 * 60;

export interface HandoverOtpReceipt {
  orderId: string;
  sentAt: string;
  expiresAt: string;
}

// Called by the vendor when they are standing in front of the customer. While a code is still
// live, a resend repeats that same code. A new code is minted only when there is none or it has
// expired. The vendor never sees the code; the customer reads it back to them.
export async function requestHandoverOtp(orderId: string, actor: ActorContext): Promise<HandoverOtpReceipt> {
  return withActor(actor, async (c) => {
    const { rows } = await c.query<{
      id: string;
      status: OrderStatus;
      store_id: string;
      handover_otp: string | null;
      otp_live: boolean;
      attempts: number;
      mints: number;
      sent_at: Date | null;
      resend_in: number | null;
    }>(
      `select id, status, store_id, handover_otp, handover_otp_attempts as attempts, handover_otp_mints as mints,
              (handover_otp is not null and handover_otp_expires_at > now()) as otp_live,
              handover_otp_sent_at as sent_at,
              greatest(0, ceil(extract(epoch from (handover_otp_sent_at + make_interval(secs => $2) - now()))))::int as resend_in
         from orders where id = $1 for update`,
      [orderId, HANDOVER_OTP_RESEND_SECONDS],
    );
    const order = rows[0];
    if (!order) throw notFound('Order not found');
    if (actor.role === 'vendor' && order.store_id !== actor.storeId) throw notFound('Order not found');
    if (actor.role !== 'vendor') throw forbidden('Only the delivering store can send the code');
    if (order.status !== 'out_for_delivery') throw conflict('The delivery code can be sent once the order is out for delivery');
    const burned = !order.otp_live && order.attempts >= HANDOVER_OTP_MAX_ATTEMPTS;
    if (burned && order.sent_at) {
      const wait = Math.ceil((order.sent_at.getTime() + HANDOVER_OTP_BURN_WAIT_SECONDS * 1000 - Date.now()) / 1000);
      if (wait > 0) throw conflict(`Too many wrong codes. Wait ${wait}s before sending a new one.`, { retryAfterSeconds: wait });
    }
    if (order.otp_live && order.sent_at && order.resend_in && order.resend_in > 0) {
      throw conflict(`A code was just sent. Try again in ${order.resend_in}s`, { retryAfterSeconds: order.resend_in });
    }
    const reusing = Boolean(order.otp_live && order.handover_otp);
    if (!reusing && order.mints >= HANDOVER_OTP_MAX_MINTS) {
      throw conflict('This order has had too many delivery codes. Contact support.');
    }

    const code = reusing && order.handover_otp ? order.handover_otp : crypto.randomInt(1000, 10000).toString();
    const stamped = await c.query<{ sent_at: Date; expires_at: Date }>(
      `update orders
          set handover_otp = $2,
              handover_otp_sent_at = now(),
              handover_otp_expires_at = case when $4 then handover_otp_expires_at else now() + make_interval(mins => $3) end,
              handover_otp_attempts = case when $4 then handover_otp_attempts else 0 end,
              handover_otp_mints = case when $4 then handover_otp_mints else handover_otp_mints + 1 end
        where id = $1
        returning handover_otp_sent_at as sent_at, handover_otp_expires_at as expires_at`,
      [order.id, code, HANDOVER_OTP_TTL_MINUTES, reusing],
    );
    await enqueue(c, 'order.handover_otp', { orderId: order.id, code });
    const row = stamped.rows[0]!;
    return { orderId: order.id, sentAt: row.sent_at.toISOString(), expiresAt: row.expires_at.toISOString() };
  });
}

async function expireReservationsInTx(batchSize = 50): Promise<number> {
  return asSystem(async (c) => {
    // Every pending order of a due checkout is locked in id order, the same order markPaid and
    // cancelForCustomer use, so an expiry and a payment for one split checkout cannot deadlock.
    // The status is checked again after each lock, so a row paid meanwhile is skipped.
    const { rows } = await c.query<{ id: string }>(
      `with due as (
         select id, checkout_id from orders
          where status = 'pending_payment' and reserved_until < now()
          order by reserved_until
          limit $1
       )
       select o.id from orders o
        where o.status = 'pending_payment'
          and (o.id in (select id from due)
               or o.checkout_id in (select checkout_id from due where checkout_id is not null))
        order by o.id
        for update of o`,
      [batchSize],
    );
    for (const { id } of rows) {
      await releaseStock(c, id);
      await ormFor(c).update(orders).set({ status: 'expired', reservedUntil: null }).where(eq(orders.id, id));
      await recordStatus(c, id, 'pending_payment', 'expired', { role: 'system', uid: null }, 'Order cancelled');
      await enqueue(c, 'order.status_changed', { orderId: id, from: 'pending_payment', to: 'expired' });
    }
    return rows.length;
  });
}

export async function expireReservations(batchSize = 50): Promise<number> {
  const expired = await expireReservationsInTx(batchSize);
  if (expired) void bumpCatalog();
  return expired;
}

// An unpaid split checkout is one payment. Cancelling one delivery cancels the others too, otherwise
// paying for what is left would charge for the cancelled delivery as well.
export async function cancelForCustomer(orderId: string, customerId: string, reason: string) {
  const actor: ActorContext = { role: 'customer', uid: customerId };
  return withActor(actor, async (c) => {
    const orm = ormFor(c);
    const [order] = await orm
      .select({ status: orders.status, checkoutId: orders.checkoutId })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.customerId, customerId)));
    if (!order) throw notFound('Order not found');
    let siblings: string[] = [];
    if (order.status === 'pending_payment' && order.checkoutId) {
      // Same lock order as markPaid, so a payment landing now cannot deadlock with this cancel.
      const mates = await orm
        .select({ id: orders.id, status: orders.status })
        .from(orders)
        .where(eq(orders.checkoutId, order.checkoutId))
        .orderBy(asc(orders.id))
        .for('update');
      siblings = mates.filter((row) => row.id !== orderId && row.status === 'pending_payment').map((row) => row.id);
    }
    await transitionOrder({ orderId, to: 'cancelled', actor, reason }, c);
    for (const id of siblings) await transitionOrder({ orderId: id, to: 'cancelled', actor, reason }, c);
    return getOrder(c, orderId, actor);
  });
}

// A paid order the shop has not accepted in time is cancelled and refunded, and the shop is taken
// offline: nobody is watching its Seller Hub, so the next orders would wait the same way.
export async function cancelUnaccepted(batchSize = 20): Promise<number> {
  const rows = await asSystem((c) => ormFor(c)
    .select({ id: orders.id, storeId: orders.storeId })
    .from(orders)
    .where(and(eq(orders.status, 'placed'), lt(orders.placedAt, sql`now() - make_interval(mins => ${config.ORDER_ACCEPT_MINUTES})`)))
    .orderBy(asc(orders.placedAt))
    .limit(batchSize));
  let cancelled = 0;
  for (const row of rows) {
    try {
      await transitionOrder({
        orderId: row.id,
        to: 'cancelled',
        actor: SYSTEM,
        reason: `The shop did not confirm your order within ${config.ORDER_ACCEPT_MINUTES} minutes. You are refunded in full.`,
      });
    } catch (err) {
      // The shop accepted it between the scan and the lock.
      if (err instanceof HttpError && err.status === 409) continue;
      throw err;
    }
    await ormFor(pool)
      .update(stores)
      .set({ isOnline: false })
      .where(and(eq(stores.id, row.storeId!), eq(stores.isOnline, true)));
    logger.warn({ orderId: row.id, storeId: row.storeId }, 'order not accepted in time, cancelled and store taken offline');
    cancelled += 1;
  }
  return cancelled;
}

// Any sibling that is no longer waiting for payment makes the shared payment wrong, so the
// customer is sent back to place the order again.
export async function checkoutStillPayable(orderId: string): Promise<boolean> {
  // Any other delivery of the same checkout that left pending_payment.
  const [broken] = await asSystem((c) => ormFor(c)
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.checkoutId, sql`(select o.checkout_id from orders o where o.id = ${orderId})`),
        ne(orders.status, 'pending_payment'),
      ),
    )
    .limit(1));
  return !broken;
}
