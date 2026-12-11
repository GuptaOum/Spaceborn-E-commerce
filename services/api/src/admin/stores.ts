import { and, asc, desc, eq, gt, inArray, sql, type SQL } from 'drizzle-orm';
import type pg from 'pg';
import { withActor } from '../db/actor.js';
import { db, ormFor, txDb, type Orm } from '../db/orm.js';
import { categories, fabJobs, inventory, orderItems, orders, products, storeMessages, stores, users } from '../db/schema.js';

// Data access for the admin panel's store screens. Every query is limited to the admin's regions;
// `cities` is null for an admin who sees all of them.

export const inCities = (cities: string[] | null): SQL | undefined =>
  cities ? inArray(sql`sb_city_key(${stores.city})`, cities) : undefined;

const messageFields = {
  id: storeMessages.id,
  senderRole: storeMessages.senderRole,
  body: storeMessages.body,
  createdAt: storeMessages.createdAt,
};

export async function listStores(status: string | null, cities: string[] | null, limit: number, offset: number) {
  return db
    .select({
      id: stores.id,
      name: stores.name,
      phone: stores.phone,
      gstin: stores.gstin,
      addressLine: stores.addressLine,
      city: stores.city,
      pincode: stores.pincode,
      latitude: stores.latitude,
      longitude: stores.longitude,
      deliveryRadiusKm: stores.deliveryRadiusKm,
      status: stores.status,
      isOnline: stores.isOnline,
      reviewNote: stores.reviewNote,
      createdAt: stores.createdAt,
      ownerEmail: users.email,
      ownerName: users.fullName,
    })
    .from(stores)
    .innerJoin(users, eq(users.id, stores.ownerId))
    .where(and(status ? eq(stores.status, status) : undefined, inCities(cities)))
    .orderBy(desc(stores.createdAt))
    .limit(limit)
    .offset(offset);
}

export async function scopedStore(id: string, cities: string[] | null) {
  const [store] = await db
    .select({ id: stores.id, name: stores.name, city: stores.city, status: stores.status, isOnline: stores.isOnline })
    .from(stores)
    .where(and(eq(stores.id, id), inCities(cities)));
  return store ?? null;
}

const unitsIn = (statusFilter: SQL) => sql<number>`(select coalesce(sum(${orderItems.quantity}), 0)::int
    from ${orderItems} join ${orders} on ${orders.id} = ${orderItems.orderId}
   where ${orderItems.productId} = ${products.id} and ${orders.storeId} = ${inventory.storeId}
     and ${statusFilter})`;

export async function storeShelf(storeId: string) {
  // The sold and held counts read orders, so this runs as an admin (row-level security, migration 018).
  return withActor({ role: 'admin', uid: null }, (c) => ormFor(c)
    .select({
      productId: products.id,
      sku: products.sku,
      name: products.name,
      brand: products.brand,
      categoryId: products.categoryId,
      categoryName: categories.name,
      mrp: products.mrp,
      badges: products.badges,
      isActive: products.isActive,
      price: inventory.price,
      stock: inventory.stock,
      isListed: inventory.isListed,
      updatedAt: inventory.updatedAt,
      holdKind: inventory.holdKind,
      holdReason: inventory.holdReason,
      aboveMrp: sql<boolean>`${inventory.price} > ${products.mrp}`,
      unitsSold: unitsIn(sql`${orders.status} not in ('pending_payment', 'cancelled', 'expired')`),
      unitsHeld: unitsIn(sql`${orders.status} = 'pending_payment'`),
      imageUrl: sql<string | null>`case when ${products.imageKey} is not null
        then '/v1/catalog/products/' || ${products.id}::text || '/image' else ${products.imageUrl} end`,
    })
    .from(inventory)
    .innerJoin(products, eq(products.id, inventory.productId))
    .innerJoin(categories, eq(categories.id, products.categoryId))
    .where(eq(inventory.storeId, storeId))
    .orderBy(desc(inventory.isListed), asc(categories.name), asc(products.name))
    .limit(500));
}

export async function pendingProposalCount(storeId: string): Promise<number> {
  const rows = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from product_submissions where store_id = ${storeId} and status = 'pending'`,
  );
  return rows.rows[0]?.n ?? 0;
}

export async function listMessages(storeId: string, afterId: number) {
  return db
    .select(messageFields)
    .from(storeMessages)
    .where(and(eq(storeMessages.storeId, storeId), gt(storeMessages.id, afterId)))
    .orderBy(asc(storeMessages.id))
    .limit(100);
}

export async function postAdminMessage(orm: Orm, storeId: string, adminUid: string, body: string) {
  const [message] = await orm
    .insert(storeMessages)
    .values({ storeId, senderRole: 'admin', senderId: adminUid, body: body.slice(0, 2000) })
    .returning(messageFields);
  return message!;
}

/** One shop's listing of one product, locked for the rest of the transaction. */
export async function lockListing(client: pg.PoolClient, storeId: string, productId: string, cities: string[] | null) {
  const [row] = await txDb(client)
    .select({
      storeName: stores.name,
      city: stores.city,
      name: products.name,
      sku: products.sku,
      price: inventory.price,
      mrp: products.mrp,
      holdKind: inventory.holdKind,
    })
    .from(inventory)
    .innerJoin(stores, eq(stores.id, inventory.storeId))
    .innerJoin(products, eq(products.id, inventory.productId))
    .where(and(eq(inventory.storeId, storeId), eq(inventory.productId, productId), inCities(cities)))
    .for('update', { of: inventory });
  return row ?? null;
}

export async function setHold(client: pg.PoolClient, storeId: string, productId: string, kind: string, reason: string) {
  await txDb(client)
    .update(inventory)
    .set({ isListed: false, holdKind: kind, holdReason: reason, heldAt: sql`now()` })
    .where(and(eq(inventory.storeId, storeId), eq(inventory.productId, productId)));
}

export async function liftHold(client: pg.PoolClient, storeId: string, productId: string, relist: boolean) {
  await txDb(client)
    .update(inventory)
    .set({ isListed: relist, holdKind: null, holdReason: null, heldAt: null })
    .where(and(eq(inventory.storeId, storeId), eq(inventory.productId, productId)));
}

// ---- Store decisions (inside the caller's transaction) --------------------------------------

export async function lockStore(client: pg.PoolClient, storeId: string, cities: string[] | null) {
  const [store] = await txDb(client)
    .select({ id: stores.id, ownerId: stores.ownerId, status: stores.status, city: stores.city, name: stores.name })
    .from(stores)
    .where(and(eq(stores.id, storeId), inCities(cities)))
    .for('update');
  return store ?? null;
}

export async function setStoreStatus(client: pg.PoolClient, storeId: string, status: string, note: string | null) {
  await txDb(client)
    .update(stores)
    .set({
      status: sql`${status}::store_status`,
      reviewNote: note,
      // Only an approved shop may stay online.
      isOnline: status === 'approved' ? sql`${stores.isOnline}` : false,
    })
    .where(eq(stores.id, storeId));
}

export async function openOrdersOf(client: pg.PoolClient, storeId: string) {
  return txDb(client)
    .select({ id: orders.id, status: orders.status })
    .from(orders)
    .where(and(eq(orders.storeId, storeId), inArray(orders.status, ['placed', 'accepted', 'packing', 'ready_for_pickup', 'out_for_delivery'])))
    .orderBy(asc(orders.id));
}

export async function openJobsOf(client: pg.PoolClient, storeId: string) {
  return txDb(client)
    .select({ id: fabJobs.id })
    .from(fabJobs)
    .where(and(eq(fabJobs.storeId, storeId), inArray(fabJobs.status, ['submitted', 'quoted', 'pending_payment', 'in_production', 'ready'])))
    .orderBy(asc(fabJobs.id));
}

export async function jobsOnTheRoad(client: pg.PoolClient, storeId: string): Promise<number> {
  const [row] = await txDb(client)
    .select({ n: sql<number>`count(*)::int` })
    .from(fabJobs)
    .where(and(eq(fabJobs.storeId, storeId), eq(fabJobs.status, 'out_for_delivery')));
  return row?.n ?? 0;
}
