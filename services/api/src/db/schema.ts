import { bigint, bigserial, boolean, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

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

export const categories = pgTable('categories', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  isVisible: boolean('is_visible').notNull().default(true),
});

export const products = pgTable('products', {
  id: uuid('id').primaryKey().defaultRandom(),
  sku: text('sku').notNull(),
  name: text('name').notNull(),
  imageKey: text('image_key'),
  isActive: boolean('is_active').notNull().default(true),
});

export const productReviews = pgTable('product_reviews', {
  id: uuid('id').primaryKey().defaultRandom(),
  productId: uuid('product_id').notNull(),
  userId: text('user_id').notNull(),
  rating: integer('rating').notNull(),
  title: text('title'),
  content: text('content').notNull(),
  ...timestamps,
});

export const orders = pgTable('orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderNumber: bigint('order_number', { mode: 'number' }).notNull(),
  customerId: text('customer_id').notNull(),
  status: text('status').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const orderItems = pgTable('order_items', {
  orderId: uuid('order_id').notNull(),
  productId: uuid('product_id').notNull(),
  sku: text('sku').notNull(),
});
