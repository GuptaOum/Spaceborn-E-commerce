import { bigserial, boolean, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

// Typed table definitions for Drizzle. The SQL files in migrations/ stay the source of truth for the
// schema; tables are added here as each module moves to the query builder.

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
};

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email'),
  fullName: text('full_name'),
  phone: text('phone'),
  role: text('role').notNull(),
  ...timestamps,
});

export const stores = pgTable('stores', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: text('owner_id').notNull(),
  name: text('name').notNull(),
  city: text('city').notNull(),
  status: text('status').notNull(),
  ...timestamps,
});

export const adminMembers = pgTable('admin_members', {
  email: text('email').primaryKey(),
  displayName: text('display_name'),
  regions: text('regions').array(),
  isOwner: boolean('is_owner').notNull().default(false),
  addedBy: text('added_by'),
  note: text('note'),
  ...timestamps,
});

export const adminAuditLog = pgTable('admin_audit_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  actorId: text('actor_id'),
  actorEmail: text('actor_email'),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  city: text('city'),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});
