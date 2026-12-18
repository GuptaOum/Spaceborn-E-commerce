import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireAuth } from '../auth.js';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/orm.js';
import { stores, users } from '../db/schema.js';
import { cartProducts } from '../catalog/nearby.js';
import { cartSyncEnabled, readCart, writeCart } from '../cart/store.js';
import { conflict, HttpError, parse } from '../errors.js';
import { limitRequests } from '../lib/guestLimit.js';
import { MAX_ITEMS_PER_LINE } from '../orders/pricing.js';
import { latitude, longitude, phone, uuid } from './schemas.js';
import { pool } from '../db/pool.js';
import { recommend } from '../recommend/service.js';

export const meRouter = Router();
meRouter.use(requireAuth);

meRouter.get('/', async (req, res) => {
  const user = currentUser(req);
  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      phone: users.phone,
      role: users.role,
      storeId: stores.id,
      storeStatus: stores.status,
    })
    .from(users)
    .leftJoin(stores, eq(stores.ownerId, users.id))
    .where(eq(users.id, user.uid));
  res.json({ user: { ...row, tokenRole: user.role } });
});

meRouter.patch('/', async (req, res) => {
  const body = parse(z.object({ fullName: z.string().trim().min(2).max(80).optional(), phone: phone.optional() }), req.body);
  const [row] = await db
    .update(users)
    .set({
      fullName: sql`coalesce(${body.fullName ?? null}, ${users.fullName})`,
      phone: sql`coalesce(${body.phone ?? null}, ${users.phone})`,
    })
    .where(eq(users.id, currentUser(req).uid))
    .returning({ id: users.id, email: users.email, fullName: users.fullName, phone: users.phone, role: users.role });
  res.json({ user: row });
});

// The account's saved cart, so it follows the shopper between devices. The page keeps its own copy and
// works without this one; `enabled: false` tells it there is nowhere to save (no CARTS_TABLE).
meRouter.get('/cart', async (req, res) => {
  const q = parse(z.object({ lat: latitude, lng: longitude }), req.query);
  if (!cartSyncEnabled()) {
    res.json({ enabled: false, version: 0, items: [], products: [] });
    return;
  }
  const cart = await readCart(currentUser(req).uid);
  const products = await cartProducts(pool, q.lat, q.lng, cart.lines.map((l) => l.productId));
  // A product taken off the catalog since it was saved drops out of the cart.
  const active = new Set(products.map((p) => p.id));
  res.json({ enabled: true, version: cart.version, items: cart.lines.filter((l) => active.has(l.productId)), products });
});

const cartBody = z.object({
  /** The version this cart was based on. An older one than what is saved is refused with 409. */
  version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1),
  items: z
    .array(z.object({ productId: uuid, quantity: z.number().int().min(1).max(MAX_ITEMS_PER_LINE) }))
    .max(100)
    .refine((items) => new Set(items.map((i) => i.productId)).size === items.length, 'Each product may appear once'),
});

meRouter.put('/cart', limitRequests([{ name: 'cart1m', seconds: 60, max: 120 }]), async (req, res) => {
  const body = parse(cartBody, req.body);
  if (!cartSyncEnabled()) throw new HttpError(503, 'cart_sync_off', 'Carts are not saved on this server');
  const version = await writeCart(currentUser(req).uid, body.version, body.items);
  if (version === null) throw conflict('This cart was changed on another device');
  res.json({ version });
});

// "Recommended for you" and "Buy again". The page sends the product ids in its cart, which a guest's
// browser holds and which may be a moment ahead of the saved one.
meRouter.get('/recommendations', async (req, res) => {
  const user = currentUser(req);
  const q = parse(
    z.object({
      lat: latitude,
      lng: longitude,
      cart: z
        .string()
        .max(20 * 37)
        .optional()
        .transform((v) => (v ? v.split(',').filter(Boolean) : []))
        .pipe(z.array(uuid).max(20)),
      limit: z.coerce.number().int().min(1).max(24).default(12),
    }),
    req.query,
  );
  res.json(await recommend(pool, { customerId: user.uid, lat: q.lat, lng: q.lng, cart: q.cart, limit: q.limit }));
});
