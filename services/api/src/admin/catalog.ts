import { and, desc, eq, gt, sql } from 'drizzle-orm';
import type pg from 'pg';
import { db, txDb } from '../db/orm.js';
import { inventory, products, serviceListings, stores, users } from '../db/schema.js';
import { listingFields } from '../vendor/service.js';
import { inCities } from './stores.js';

// Master catalog writes and the print & CNC review queue for the admin panel.

export const productFields = {
  id: products.id,
  sku: products.sku,
  name: products.name,
  categoryId: products.categoryId,
  brand: products.brand,
  description: products.description,
  imageUrl: products.imageUrl,
  mpn: products.mpn,
  mrp: products.mrp,
  gstRate: products.gstRate,
  hsn: products.hsn,
  specs: products.specs,
  badges: products.badges,
  isChoice: sql<boolean>`('our_pick' = any(${products.badges}))`,
  isActive: products.isActive,
  updatedAt: products.updatedAt,
};

export interface ProductInput {
  sku: string;
  name: string;
  categoryId: string;
  brand?: string;
  description: string;
  imageUrl?: string;
  mrp: number;
  gstRate: number;
  hsn?: string;
  specs: Record<string, string>;
  isActive: boolean;
  badges: string[];
}

/** Returns null when the SKU is taken. */
export async function createProduct(p: ProductInput) {
  const [product] = await db
    .insert(products)
    .values({ ...p, brand: p.brand ?? null, imageUrl: p.imageUrl ?? null, hsn: p.hsn ?? null })
    .onConflictDoNothing({ target: products.sku })
    .returning(productFields);
  return product ?? null;
}

/** Specs merge into the existing ones. New name or description text clears the search vector for the worker to rebuild. */
export async function updateProduct(id: string, p: Partial<Omit<ProductInput, 'sku'>>) {
  const { specs, ...rest } = p;
  const set: Record<string, unknown> = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  if (specs) set.specs = sql`coalesce(${products.specs}, '{}'::jsonb) || ${JSON.stringify(specs)}::jsonb`;
  if (p.name !== undefined || p.description !== undefined) set.textEmbedding = null;
  if (Object.keys(set).length === 0) set.updatedAt = sql`${products.updatedAt}`;
  const [product] = await db
    .update(products)
    .set(set as never)
    .where(eq(products.id, id))
    .returning(productFields);
  return product ?? null;
}

export async function setBadges(id: string, badges: string[]) {
  const [product] = await db.update(products).set({ badges }).where(eq(products.id, id)).returning(productFields);
  return product ?? null;
}

export async function listedAbove(productId: string, mrp: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(inventory)
    .where(and(eq(inventory.productId, productId), eq(inventory.isListed, true), gt(inventory.price, mrp)));
  return row?.n ?? 0;
}

// ---- Print & CNC services -------------------------------------------------------------------

export async function listServices(status: string | null, cities: string[] | null, limit: number, offset: number) {
  return db
    .select({ ...listingFields, storeName: stores.name, city: stores.city, storeStatus: stores.status, ownerEmail: users.email })
    .from(serviceListings)
    .innerJoin(stores, eq(stores.id, serviceListings.storeId))
    .innerJoin(users, eq(users.id, stores.ownerId))
    .where(and(status ? eq(serviceListings.status, status) : undefined, inCities(cities)))
    .orderBy(desc(serviceListings.updatedAt))
    .limit(limit)
    .offset(offset);
}

export async function lockListing(client: pg.PoolClient, id: string, cities: string[] | null) {
  const [row] = await txDb(client)
    .select({ id: serviceListings.id, status: serviceListings.status, kind: serviceListings.kind, storeStatus: stores.status, city: stores.city })
    .from(serviceListings)
    .innerJoin(stores, eq(stores.id, serviceListings.storeId))
    .where(and(eq(serviceListings.id, id), inCities(cities)))
    .for('update', { of: serviceListings });
  return row ?? null;
}

export async function setListingStatus(client: pg.PoolClient, id: string, status: string, note: string | null) {
  await txDb(client)
    .update(serviceListings)
    .set({ status: sql`${status}::listing_status`, reviewNote: note })
    .where(eq(serviceListings.id, id));
}
