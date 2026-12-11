import { bigint, bigserial, boolean, doublePrecision, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

// Typed table definitions for Drizzle. The SQL files in migrations/ stay the source of truth for the
// schema; tables are added here as each module moves to the query builder.

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
};

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email'),
  emailVerified: boolean('email_verified').notNull().default(false),
  fullName: text('full_name'),
  phone: text('phone'),
  role: text('role').notNull(),
  ...timestamps,
});

export const stores = pgTable('stores', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: text('owner_id').notNull(),
  name: text('name').notNull(),
  phone: text('phone').notNull(),
  gstin: text('gstin'),
  addressLine: text('address_line').notNull(),
  city: text('city').notNull(),
  pincode: text('pincode').notNull(),
  latitude: doublePrecision('latitude').notNull(),
  longitude: doublePrecision('longitude').notNull(),
  deliveryRadiusKm: numeric('delivery_radius_km', { precision: 5, scale: 2, mode: 'number' }).notNull().default(5),
  avgPrepMinutes: integer('avg_prep_minutes').notNull().default(8),
  status: text('status').notNull(),
  isOnline: boolean('is_online').notNull().default(false),
  reviewNote: text('review_note'),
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
  description: text('description').notNull().default(''),
  keywords: text('keywords').array().notNull().default([]),
  icon: text('icon').notNull().default('box'),
  sortOrder: integer('sort_order').notNull().default(0),
  isVisible: boolean('is_visible').notNull().default(true),
  textEmbedding: text('text_embedding'),
  embeddingModel: text('embedding_model'),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const storefrontVersions = pgTable('storefront_versions', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  settings: jsonb('settings').notNull(),
  note: text('note'),
  publishedBy: text('published_by').notNull(),
  restoredFrom: bigint('restored_from', { mode: 'number' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const products = pgTable('products', {
  id: uuid('id').primaryKey().defaultRandom(),
  sku: text('sku').notNull(),
  name: text('name').notNull(),
  categoryId: text('category_id').notNull(),
  brand: text('brand'),
  description: text('description').notNull().default(''),
  mpn: text('mpn'),
  badges: text('badges').array().notNull().default([]),
  imageUrl: text('image_url'),
  mrp: numeric('mrp', { precision: 10, scale: 2, mode: 'number' }).notNull(),
  gstRate: numeric('gst_rate', { precision: 4, scale: 2, mode: 'number' }).notNull().default(18),
  hsn: text('hsn'),
  specs: jsonb('specs').$type<Record<string, string>>().notNull().default({}),
  imageKey: text('image_key'),
  textEmbedding: text('text_embedding'),
  isActive: boolean('is_active').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const inventory = pgTable(
  'inventory',
  {
    storeId: uuid('store_id').notNull(),
    productId: uuid('product_id').notNull(),
    price: numeric('price', { precision: 10, scale: 2, mode: 'number' }).notNull(),
    stock: integer('stock').notNull(),
    isListed: boolean('is_listed').notNull().default(true),
    holdKind: text('hold_kind'),
    holdReason: text('hold_reason'),
    heldAt: timestamp('held_at', { withTimezone: true, mode: 'date' }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.storeId, t.productId] })],
);

export const storeMessages = pgTable('store_messages', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  storeId: uuid('store_id').notNull(),
  senderRole: text('sender_role').notNull(),
  senderId: text('sender_id').notNull(),
  body: text('body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const serviceListings = pgTable('service_listings', {
  id: uuid('id').primaryKey().defaultRandom(),
  storeId: uuid('store_id').notNull(),
  kind: text('kind').notNull(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  materials: text('materials').array().notNull(),
  maxXmm: integer('max_x_mm').notNull(),
  maxYmm: integer('max_y_mm').notNull(),
  maxZmm: integer('max_z_mm').notNull(),
  startingPrice: numeric('starting_price', { precision: 10, scale: 2, mode: 'number' }).notNull(),
  turnaroundHours: integer('turnaround_hours').notNull(),
  status: text('status').notNull(),
  reviewNote: text('review_note'),
  isActive: boolean('is_active').notNull().default(true),
  ...timestamps,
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
  storeId: uuid('store_id'),
  checkoutId: uuid('checkout_id'),
  status: text('status').notNull(),
  itemsTotal: numeric('items_total', { precision: 10, scale: 2, mode: 'number' }),
  grandTotal: numeric('grand_total', { precision: 10, scale: 2, mode: 'number' }),
  deliveryAddress: jsonb('delivery_address'),
  idempotencyKey: text('idempotency_key'),
  placedAt: timestamp('placed_at', { withTimezone: true, mode: 'date' }),
  reservedUntil: timestamp('reserved_until', { withTimezone: true, mode: 'date' }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const orderItems = pgTable('order_items', {
  orderId: uuid('order_id').notNull(),
  productId: uuid('product_id').notNull(),
  sku: text('sku').notNull(),
  quantity: integer('quantity').notNull(),
});

export const fabJobs = pgTable('fab_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  customerId: text('customer_id').notNull(),
  listingId: uuid('listing_id').notNull(),
  storeId: uuid('store_id').notNull(),
  kind: text('kind').notNull(),
  material: text('material').notNull(),
  quantity: integer('quantity').notNull(),
  notes: text('notes').notNull().default(''),
  status: text('status').notNull(),
  quoteAmount: numeric('quote_amount', { precision: 10, scale: 2, mode: 'number' }),
  quoteNote: text('quote_note'),
  readyInHours: integer('ready_in_hours'),
  quoteExpiresAt: timestamp('quote_expires_at', { withTimezone: true, mode: 'date' }),
  deliveryFee: numeric('delivery_fee', { precision: 10, scale: 2, mode: 'number' }),
  platformFee: numeric('platform_fee', { precision: 10, scale: 2, mode: 'number' }),
  grandTotal: numeric('grand_total', { precision: 10, scale: 2, mode: 'number' }),
  deliveryAddress: jsonb('delivery_address').notNull(),
  distanceKm: numeric('distance_km', { precision: 6, scale: 2, mode: 'number' }).notNull(),
  closeReason: text('close_reason'),
  quotedAt: timestamp('quoted_at', { withTimezone: true, mode: 'date' }),
  paidAt: timestamp('paid_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const fabFiles = pgTable('fab_files', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerId: text('owner_id').notNull(),
  jobId: uuid('job_id'),
  storageKey: text('storage_key').notNull(),
  fileName: text('file_name').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const fabJobHistory = pgTable('fab_job_history', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  jobId: uuid('job_id').notNull(),
  fromStatus: text('from_status'),
  toStatus: text('to_status').notNull(),
  actorId: text('actor_id'),
  actorRole: text('actor_role').notNull(),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const checkouts = pgTable('checkouts', {
  id: uuid('id').primaryKey().defaultRandom(),
  customerId: text('customer_id').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  itemsTotal: numeric('items_total', { precision: 10, scale: 2, mode: 'number' }).notNull(),
  deliveryFee: numeric('delivery_fee', { precision: 10, scale: 2, mode: 'number' }).notNull(),
  platformFee: numeric('platform_fee', { precision: 10, scale: 2, mode: 'number' }).notNull(),
  grandTotal: numeric('grand_total', { precision: 10, scale: 2, mode: 'number' }).notNull(),
  deliveryAddress: jsonb('delivery_address').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const payments = pgTable('payments', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id'),
  fabJobId: uuid('fab_job_id'),
  checkoutId: uuid('checkout_id'),
  provider: text('provider').notNull(),
  providerOrderId: text('provider_order_id').notNull(),
  providerPaymentId: text('provider_payment_id'),
  amountPaise: bigint('amount_paise', { mode: 'number' }).notNull(),
  status: text('status').notNull().default('created'),
  ...timestamps,
});

export const orderStatusHistory = pgTable('order_status_history', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  orderId: uuid('order_id').notNull(),
  fromStatus: text('from_status'),
  toStatus: text('to_status').notNull(),
  actorId: text('actor_id'),
  actorRole: text('actor_role').notNull(),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const productSubmissions = pgTable('product_submissions', {
  id: uuid('id').primaryKey().defaultRandom(),
  storeId: uuid('store_id').notNull(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  categoryId: text('category_id').notNull(),
  brand: text('brand'),
  mpn: text('mpn'),
  mrp: numeric('mrp', { precision: 10, scale: 2, mode: 'number' }).notNull(),
  price: numeric('price', { precision: 10, scale: 2, mode: 'number' }).notNull(),
  stock: integer('stock').notNull(),
  imageKey: text('image_key').notNull(),
  status: text('status').notNull().default('pending'),
  reviewNote: text('review_note'),
  productId: uuid('product_id'),
  // pgvector columns. Written with an explicit ::vector cast; similarity search stays in SQL.
  textEmbedding: text('text_embedding'),
  embeddingModel: text('embedding_model'),
  imageEmbedding: text('image_embedding'),
  imageEmbeddingModel: text('image_embedding_model'),
  ...timestamps,
});
