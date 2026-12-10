import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireAuth } from '../auth.js';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/orm.js';
import { stores, users } from '../db/schema.js';
import { parse } from '../errors.js';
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

// "Recommended for you" and "Buy again". The cart lives in the browser, so the page sends its product ids.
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
