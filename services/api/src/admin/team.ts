import type { Request } from 'express';
import { z } from 'zod';
import { adminScope, currentUser, DEFAULT_ADMIN_EMAILS, forgetUser, normalizeEmail, revokeSessions, type AdminScope } from '../auth.js';
import { and, desc, eq, inArray, ne, sql, type AnyColumn } from 'drizzle-orm';
import { db, txDb, type Orm } from '../db/orm.js';
import { withTransaction } from '../db/pool.js';
import { adminAuditLog, adminMembers, stores, users } from '../db/schema.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { logger } from '../logger.js';
import { cityKey } from '../lib/city.js';

export interface AdminMember {
  email: string;
  displayName: string | null;
  regions: string[] | null;
  isOwner: boolean;
  addedBy: string | null;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** Set once the person has signed in at least once. */
  userId: string | null;
  lastSeenAt: Date | null;
}

const memberFields = {
  email: adminMembers.email,
  displayName: adminMembers.displayName,
  regions: adminMembers.regions,
  isOwner: adminMembers.isOwner,
  addedBy: adminMembers.addedBy,
  note: adminMembers.note,
  createdAt: adminMembers.createdAt,
  updatedAt: adminMembers.updatedAt,
  userId: users.id,
  lastSeenAt: users.updatedAt,
};

/** Users are matched by normalised email, so an admin can be invited before their first sign-in. */
const userEmail = sql`lower(btrim(${users.email}))`;
/** The one spelling of a city (see cityKey); the database function keeps SQL and TypeScript in step. */
const cityKeyOf = (column: AnyColumn) => sql<string>`sb_city_key(${column})`;

function membersQuery(orm: Orm = db) {
  return orm.select(memberFields).from(adminMembers).leftJoin(users, eq(userEmail, adminMembers.email));
}

async function getMember(email: string): Promise<AdminMember | undefined> {
  const [member] = await membersQuery().where(eq(adminMembers.email, email));
  return member;
}

export const memberEmail = z.string().trim().toLowerCase().email().max(200);

/** Store cities in their one spelling (see cityKey), de-duplicated. An empty list is rejected: use null for "all regions". */
export const regionList = z
  .array(z.string().trim().min(2).max(60))
  .min(1)
  .max(50)
  .transform((cities) => [...new Set(cities.map(cityKey).filter(Boolean))]);

export async function listMembers(): Promise<AdminMember[]> {
  return membersQuery().orderBy(desc(adminMembers.isOwner), adminMembers.createdAt);
}

/** Cities that currently have a store, so the panel can offer real choices. */
export async function listRegions(): Promise<{ city: string; stores: number }[]> {
  const city = cityKeyOf(stores.city);
  return db
    .select({ city, stores: sql<number>`count(*)::int` })
    .from(stores)
    .where(ne(stores.status, 'rejected'))
    .groupBy(city)
    .orderBy(city);
}

export async function addMember(
  input: { email: string; displayName?: string; regions: string[] | null; isOwner: boolean; note?: string },
  actor: AdminScope,
) {
  if (input.isOwner && input.regions !== null) throw unprocessable('owner_scope', 'Owners always have access to every region');
  const inserted = await db
    .insert(adminMembers)
    .values({
      email: input.email,
      displayName: input.displayName ?? null,
      regions: input.regions,
      isOwner: input.isOwner,
      addedBy: actor.email,
      note: input.note ?? null,
    })
    .onConflictDoNothing({ target: adminMembers.email })
    .returning({ email: adminMembers.email });
  if (!inserted[0]) throw conflict(`${input.email} is already on the admin team`);
  // If they already have an account, make the role visible immediately.
  await db.update(users).set({ role: 'admin' }).where(eq(userEmail, input.email));
  const member = await getMember(input.email);
  if (!member) throw notFound('Admin not found');
  return member;
}

export async function updateMember(
  email: string,
  patch: { displayName?: string | null; regions?: string[] | null; isOwner?: boolean; note?: string | null },
  actor: AdminScope,
) {
  const lower = normalizeEmail(email);
  const [current] = await db
    .select({
      isOwner: adminMembers.isOwner,
      regions: adminMembers.regions,
      displayName: adminMembers.displayName,
      note: adminMembers.note,
    })
    .from(adminMembers)
    .where(eq(adminMembers.email, lower));
  if (!current) throw notFound('Admin not found');
  const isOwner = patch.isOwner ?? current.isOwner;
  const regions = patch.regions === undefined ? current.regions : patch.regions;
  const displayName = patch.displayName === undefined ? current.displayName : patch.displayName;
  const note = patch.note === undefined ? current.note : patch.note;
  if (isOwner && regions !== null) throw unprocessable('owner_scope', 'Owners always have access to every region');
  if (!isOwner && regions === null) {
    throw unprocessable('regions_required', 'Choose the regions this admin should keep before removing owner access');
  }
  if (lower === actor.email && !isOwner) throw conflict('You cannot remove your own owner access');
  if (DEFAULT_ADMIN_EMAILS.has(lower) && (!isOwner || regions !== null)) {
    throw conflict('The founding owner cannot be restricted');
  }
  const updated = await db
    .update(adminMembers)
    .set({ displayName, regions, isOwner, note })
    .where(eq(adminMembers.email, lower))
    .returning({ email: adminMembers.email });
  if (!updated[0]) throw notFound('Admin not found');
  const member = await getMember(lower);
  if (!member) throw notFound('Admin not found');
  return member;
}

export async function removeMember(email: string, actor: AdminScope) {
  const lower = normalizeEmail(email);
  if (lower === actor.email) throw conflict('You cannot remove yourself. Ask another owner.');
  if (DEFAULT_ADMIN_EMAILS.has(lower)) throw conflict('The founding owner cannot be removed');
  return withTransaction(async (c) => {
    const tx = txDb(c);
    const removed = await tx.delete(adminMembers).where(eq(adminMembers.email, lower)).returning({ email: adminMembers.email });
    if (!removed[0]) throw notFound('Admin not found');
    const [owners] = await tx.select({ n: sql<number>`count(*)::int` }).from(adminMembers).where(eq(adminMembers.isOwner, true));
    if ((owners?.n ?? 0) === 0) throw conflict('At least one owner must remain');
    const demoted = await tx
      .update(users)
      .set({ role: 'customer' })
      .where(and(eq(userEmail, lower), eq(users.role, 'admin')))
      .returning({ id: users.id });
    for (const u of demoted) {
      forgetUser(u.id);
      await revokeSessions(u.id);
    }
    return { email: lower, removed: true };
  });
}

/** Every admin decision is recorded; a failure to record never fails the decision. */
export async function audit(
  req: Request,
  action: string,
  target: { type: string; id: string | null; city?: string | null },
  detail: Record<string, unknown> = {},
) {
  try {
    const user = currentUser(req);
    await db.insert(adminAuditLog).values({
      actorId: user.uid,
      actorEmail: adminScope(req).email,
      action,
      targetType: target.type,
      targetId: target.id,
      city: target.city ?? null,
      detail,
    });
  } catch (err) {
    logger.warn({ err, action }, 'admin audit write failed');
  }
}

export async function listAudit(limit: number, cities: string[] | null) {
  return db
    .select({
      id: adminAuditLog.id,
      actorEmail: adminAuditLog.actorEmail,
      action: adminAuditLog.action,
      targetType: adminAuditLog.targetType,
      targetId: adminAuditLog.targetId,
      city: adminAuditLog.city,
      detail: adminAuditLog.detail,
      createdAt: adminAuditLog.createdAt,
    })
    .from(adminAuditLog)
    .where(cities === null ? undefined : inArray(cityKeyOf(adminAuditLog.city), cities))
    .orderBy(desc(adminAuditLog.createdAt))
    .limit(limit);
}
