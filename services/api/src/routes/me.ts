import { Router } from 'express';
import { z } from 'zod';
import { currentUser, requireAuth } from '../auth.js';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/orm.js';
import { stores, users } from '../db/schema.js';
import { parse } from '../errors.js';
import { phone } from './schemas.js';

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
