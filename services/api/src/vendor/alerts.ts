import type { Db } from '../db/pool.js';

// Live alerts for a shop's Seller Hub. The seller-alerts consumer group turns order events from
// Kafka into small messages on a Redis channel per store; the API holds each open Seller Hub on a
// server-sent stream subscribed to its own store's channel. Kafka gives the durable, ordered event;
// Redis pub/sub gives the fan-out to whichever API task the seller happens to be connected to.

export type SellerAlert =
  | {
      type: 'new_order';
      orderId: string;
      orderNumber: number;
      items: number;
      firstItem: string | null;
      total: number;
      at: string;
    }
  | { type: 'order_cancelled'; orderId: string; orderNumber: number; at: string };

export const storeAlertChannel = (storeId: string) => `store-alerts:${storeId}`;

interface OrderRow {
  store_id: string | null;
  order_number: number;
  grand_total: string | null;
  items: number;
  first_item: string | null;
}

/**
 * The alert a domain event should raise, and for which store; null when the event is not one a
 * seller needs to hear about live. Only ids leave the event stream, so the details come from Postgres.
 */
export async function sellerAlertFor(
  db: Db,
  event: Record<string, unknown>,
): Promise<{ storeId: string; alert: SellerAlert } | null> {
  const data = (event.data ?? {}) as Record<string, unknown>;
  const orderId = typeof data.orderId === 'string' ? data.orderId : null;
  if (!orderId) return null;
  const placed = event.type === 'order.placed';
  // A cancellation matters only for an order the shop already saw: one that was paid and placed.
  const cancelled = event.type === 'order.status_changed' && data.to === 'cancelled' && data.from !== 'pending_payment';
  if (!placed && !cancelled) return null;

  const { rows } = await db.query<OrderRow>(
    `select o.store_id, o.order_number, o.grand_total,
            (select coalesce(sum(i.quantity), 0)::int from order_items i where i.order_id = o.id) as items,
            (select p.name from order_items i join products p on p.id = i.product_id
              where i.order_id = o.id order by i.quantity desc, p.name limit 1) as first_item
       from orders o where o.id = $1`,
    [orderId],
  );
  const row = rows[0];
  if (!row?.store_id) return null;
  const at = typeof event.occurredAt === 'string' ? event.occurredAt : new Date().toISOString();
  const alert: SellerAlert = placed
    ? {
        type: 'new_order',
        orderId,
        orderNumber: Number(row.order_number),
        items: row.items,
        firstItem: row.first_item,
        total: Number(row.grand_total ?? 0),
        at,
      }
    : { type: 'order_cancelled', orderId, orderNumber: Number(row.order_number), at };
  return { storeId: row.store_id, alert };
}
