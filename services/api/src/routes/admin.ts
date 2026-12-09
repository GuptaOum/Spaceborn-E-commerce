import { Router } from 'express';
import { bumpCatalog } from '../cache.js';
import { z } from 'zod';
import {
  adminScope, currentUser, inScope, requireAdmin, requireAuth, requireGlobalAdmin, requireOwner, revokeSessions,
  scopeCities, setRoleClaims,
} from '../auth.js';
import { addMember, audit, listAudit, listMembers, listRegions, memberEmail, regionList, removeMember, updateMember } from '../admin/team.js';
import { approveSubmission, findSimilar, getAdminSubmission, listAdminSubmissions, pipeImage, rejectSubmission, submissionImage } from '../catalog/submissions.js';
import type pg from 'pg';
import * as adminStores from '../admin/stores.js';
import { db, ormFor } from '../db/orm.js';
import { pool, withTransaction, type Db } from '../db/pool.js';
import { recordRefund, refundOwed, settleRefundStatus, type RefundRequest } from '../payments/refunds.js';
import { conflict, forbidden, notFound, parse } from '../errors.js';
import { listAllOrders, orderCity, transitionOrder } from '../orders/service.js';
import { getJobFile, jobCity, listAllJobs, transitionJob } from '../fabrication/service.js';
import { LISTING_COLUMNS, streamFile } from './fabrication.js';
import { escapeLike, fabStatusList, pagination, productBadges, reason, statusList, uuid } from './schemas.js';
import { storefrontAdminRouter } from './storefront-admin.js';

export const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);
adminRouter.use(storefrontAdminRouter);

// Every regional query uses the same predicate; `cities` is null for admins who see all regions.
const CITY = (param: string) => `(${param}::text[] is null or sb_city_key(s.city) = any(${param}))`;

adminRouter.get('/whoami', (req, res) => {
  const scope = adminScope(req);
  res.json({ admin: { email: scope.email, regions: scope.regions, isOwner: scope.isOwner, isGlobal: scope.regions === null } });
});

adminRouter.get('/overview', async (req, res) => {
  const cities = scopeCities(adminScope(req));
  const { rows } = await pool.query(
    `select (select count(*) from stores s where s.status = 'pending' and ${CITY('$1')}) as "pendingStores",
            (select count(*) from stores s where s.status = 'approved' and ${CITY('$1')}) as "approvedStores",
            (select count(*) from stores s where s.status = 'approved' and s.is_online and ${CITY('$1')}) as "onlineStores",
            (select count(*) from products where is_active) as "activeProducts",
            (select count(*) from orders o join stores s on s.id = o.store_id
              where o.created_at >= date_trunc('day', now()) and o.status <> 'pending_payment' and ${CITY('$1')}) as "ordersToday",
            (select coalesce(sum(o.grand_total), 0) from orders o join stores s on s.id = o.store_id
              where o.status = 'delivered' and o.delivered_at >= date_trunc('day', now()) and ${CITY('$1')}) as "gmvToday",
            (select count(distinct p.id) from payments p
              join orders o on o.id = p.order_id or (p.checkout_id is not null and o.checkout_id = p.checkout_id)
              join stores s on s.id = o.store_id
              where p.status = 'refund_pending' and ${CITY('$1')}) as "refundsPending",
            (select count(*) from service_listings l join stores s on s.id = l.store_id
              where l.status = 'pending' and ${CITY('$1')}) as "pendingServices",
            (select count(*) from product_submissions ps join stores s on s.id = ps.store_id
              where ps.status = 'pending' and ${CITY('$1')}) as "pendingProducts",
            (select count(*) from fab_jobs j join stores s on s.id = j.store_id
              where j.status in ('submitted', 'quoted', 'pending_payment', 'in_production', 'ready', 'out_for_delivery')
                and ${CITY('$1')}) as "activeFabJobs"`,
    [cities],
  );
  res.json({ overview: Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k, Number(v)])) });
});

/** Counts per status for the review queues, so the panel can label its filters and badges. */
adminRouter.get('/queue', async (req, res) => {
  const cities = scopeCities(adminScope(req));
  const { rows } = await pool.query<{ queue: string; status: string; n: number }>(
    `select 'stores' as queue, s.status::text as status, count(*)::int as n from stores s where ${CITY('$1')} group by s.status
     union all
     select 'services', l.status::text, count(*)::int from service_listings l join stores s on s.id = l.store_id where ${CITY('$1')} group by l.status
     union all
     select 'submissions', ps.status::text, count(*)::int from product_submissions ps join stores s on s.id = ps.store_id where ${CITY('$1')} group by ps.status`,
    [cities],
  );
  const queue: Record<string, Record<string, number>> = { stores: {}, services: {}, submissions: {} };
  for (const r of rows) queue[r.queue]![r.status] = r.n;
  res.json({ queue });
});

/** Copilot usage and unmet demand, materialised from the Kafka streams by the analytics consumer. */
adminRouter.get('/ai/insights', requireGlobalAdmin, async (_req, res) => {
  const [demand, usage, funnel] = await Promise.all([
    pool.query(
      `select query, area_label as "areaLabel", area_lat::float as "lat", area_lng::float as "lng", misses,
              last_seen as "lastSeen"
         from ai_demand_signals where last_seen >= now() - interval '14 days'
        order by misses desc, last_seen desc limit 50`,
    ),
    pool.query(
      `select day::text, mode, chats, answered,
              input_tokens::float8 as "inputTokens", output_tokens::float8 as "outputTokens",
              case when chats > 0 then (latency_ms_total / chats)::int else 0 end as "avgLatencyMs"
         from ai_usage_daily where day >= current_date - 13 order by day desc, mode`,
    ),
    pool.query(`select day::text, status, events from order_funnel_daily where day >= current_date - 13 order by day desc, status`),
  ]);
  res.json({ demand: demand.rows, usage: usage.rows, funnel: funnel.rows });
});

// ---------------------------------------------------------------------------------------------
// Admin team (owners manage it; everyone can see who is on it)

adminRouter.get('/team', async (_req, res) => {
  res.json({ members: await listMembers() });
});

adminRouter.get('/regions', async (_req, res) => {
  res.json({ regions: await listRegions() });
});

const memberBody = z.object({
  email: memberEmail,
  displayName: z.string().trim().min(2).max(80).optional(),
  regions: regionList.nullable().default(null),
  isOwner: z.boolean().default(false),
  note: z.string().trim().max(300).optional(),
});

adminRouter.post('/team', requireOwner, async (req, res) => {
  const b = parse(memberBody, req.body);
  const member = await addMember(b, adminScope(req));
  await audit(req, 'team.add', { type: 'admin', id: member.email }, { regions: member.regions, isOwner: member.isOwner });
  res.status(201).json({ member });
});

adminRouter.patch('/team/:email', requireOwner, async (req, res) => {
  const email = parse(memberEmail, req.params.email);
  const b = parse(
    z.object({
      displayName: z.string().trim().min(2).max(80).nullable().optional(),
      regions: regionList.nullable().optional(),
      isOwner: z.boolean().optional(),
      note: z.string().trim().max(300).nullable().optional(),
    }),
    req.body,
  );
  const member = await updateMember(email, b, adminScope(req));
  await audit(req, 'team.update', { type: 'admin', id: member.email }, { regions: member.regions, isOwner: member.isOwner });
  res.json({ member });
});

adminRouter.delete('/team/:email', requireOwner, async (req, res) => {
  const email = parse(memberEmail, req.params.email);
  const result = await removeMember(email, adminScope(req));
  await audit(req, 'team.remove', { type: 'admin', id: result.email });
  res.json(result);
});

adminRouter.get('/audit', async (req, res) => {
  const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
  res.json({ entries: await listAudit(q.limit, scopeCities(adminScope(req))) });
});

// ---------------------------------------------------------------------------------------------
// Stores

adminRouter.get('/stores', async (req, res) => {
  const q = parse(
    pagination.extend({ status: z.enum(['pending', 'approved', 'rejected', 'suspended']).optional() }),
    req.query,
  );
  res.json({ stores: await adminStores.listStores(q.status ?? null, scopeCities(adminScope(req)), q.limit, q.offset) });
});

// Everything one store has put on its shelf, so an admin can review a vendor's listings in one place.
adminRouter.get('/stores/:id/inventory', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const store = await adminStores.scopedStore(id, scopeCities(adminScope(req)));
  if (!store) throw notFound('Store not found');
  const [rows, pendingProposals] = await Promise.all([adminStores.storeShelf(id), adminStores.pendingProposalCount(id)]);
  res.json({
    store,
    items: rows,
    summary: {
      listed: rows.filter((r) => r.isListed).length,
      inStock: rows.filter((r) => r.isListed && r.stock > 0).length,
      lowStock: rows.filter((r) => r.isListed && r.stock > 0 && r.stock <= 5).length,
      outOfStock: rows.filter((r) => r.isListed && r.stock === 0).length,
      aboveMrp: rows.filter((r) => r.isListed && r.aboveMrp).length,
      onHold: rows.filter((r) => r.holdKind).length,
      pendingProposals,
    },
  });
});

adminRouter.get('/stores/:id/messages', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const after = parse(z.object({ after: z.coerce.number().int().min(0).default(0) }), req.query).after;
  if (!(await adminStores.scopedStore(id, scopeCities(adminScope(req))))) throw notFound('Store not found');
  res.json({ messages: await adminStores.listMessages(id, after) });
});

adminRouter.post('/stores/:id/messages', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const { body } = parse(z.object({ body: z.string().trim().min(1).max(2000) }), req.body);
  if (!(await adminStores.scopedStore(id, scopeCities(adminScope(req))))) throw notFound('Store not found');
  res.status(201).json({ message: await adminStores.postAdminMessage(db, id, currentUser(req).uid, body) });
});

// ---------------------------------------------------------------------------------------------
// One shop's listing: price notices and holds. MRP is not enforced automatically when an admin
// lowers it; the admin asks the shop to reprice and takes the listing down if it does not.

async function scopedListing(c: pg.PoolClient, storeId: string, productId: string, cities: string[] | null) {
  const l = await adminStores.lockListing(c, storeId, productId, cities);
  if (!l) throw notFound('That shop does not list this product');
  return l;
}

const tellStore = (c: pg.PoolClient, storeId: string, adminUid: string, body: string) =>
  adminStores.postAdminMessage(ormFor(c), storeId, adminUid, body);

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

adminRouter.post('/stores/:id/inventory/:productId/price-notice', async (req, res) => {
  const storeId = parse(uuid, req.params.id);
  const productId = parse(uuid, req.params.productId);
  const { note } = parse(z.object({ note: z.string().trim().max(600).optional() }), req.body ?? {});
  const listing = await withTransaction(async (c) => {
    const l = await scopedListing(c, storeId, productId, scopeCities(adminScope(req)));
    if (l.price <= l.mrp) throw conflict(`${l.name} is already at or under its MRP of ${inr(l.mrp)}`);
    await tellStore(
      c,
      storeId,
      currentUser(req).uid,
      `Price notice for ${l.name} (${l.sku}): you sell it at ${inr(l.price)}, above its MRP of ${inr(l.mrp)}. ` +
        `Lower it to ${inr(l.mrp)} or less from Inventory, or we will take it off the website.` +
        (note ? `\n\n${note}` : ''),
    );
    return l;
  });
  await audit(req, 'listing.price_notice', { type: 'store', id: storeId, city: listing.city }, {
    productId, sku: listing.sku, price: listing.price, mrp: listing.mrp,
  });
  res.json({ ok: true });
});

adminRouter.post('/stores/:id/inventory/:productId/hold', async (req, res) => {
  const storeId = parse(uuid, req.params.id);
  const productId = parse(uuid, req.params.productId);
  const body = parse(z.object({ reason }), req.body);
  const result = await withTransaction(async (c) => {
    const l = await scopedListing(c, storeId, productId, scopeCities(adminScope(req)));
    // A price hold lifts itself when the shop reprices; any other reason waits for an admin.
    const kind = l.price > l.mrp ? 'above_mrp' : 'admin';
    await adminStores.setHold(c, storeId, productId, kind, body.reason);
    await tellStore(
      c,
      storeId,
      currentUser(req).uid,
      `We took ${l.name} (${l.sku}) off the website: ${body.reason}` +
        (kind === 'above_mrp'
          ? `\n\nSet the price to ${inr(l.mrp)} or less in Inventory and it goes back on the website.`
          : '\n\nReply here once it is sorted and we will put it back.'),
    );
    return { ...l, kind };
  });
  await bumpCatalog();
  await audit(req, 'listing.hold', { type: 'store', id: storeId, city: result.city }, {
    productId, sku: result.sku, kind: result.kind, reason: body.reason,
  });
  res.json({ item: { productId, isListed: false, holdKind: result.kind, holdReason: body.reason } });
});

adminRouter.delete('/stores/:id/inventory/:productId/hold', async (req, res) => {
  const storeId = parse(uuid, req.params.id);
  const productId = parse(uuid, req.params.productId);
  const result = await withTransaction(async (c) => {
    const l = await scopedListing(c, storeId, productId, scopeCities(adminScope(req)));
    if (!l.holdKind) throw conflict(`${l.name} is not on hold`);
    // Lifting never puts a price above the MRP back in front of customers.
    const relist = l.price <= l.mrp;
    await adminStores.liftHold(c, storeId, productId, relist);
    await tellStore(
      c,
      storeId,
      currentUser(req).uid,
      relist
        ? `${l.name} (${l.sku}) is back on the website.`
        : `We lifted the hold on ${l.name} (${l.sku}). List it again from Inventory once the price is ${inr(l.mrp)} or less.`,
    );
    return { ...l, relist };
  });
  await bumpCatalog();
  await audit(req, 'listing.release', { type: 'store', id: storeId, city: result.city }, { productId, sku: result.sku, relisted: result.relist });
  res.json({ item: { productId, isListed: result.relist, holdKind: null, holdReason: null } });
});

type StoreDecision = 'approved' | 'rejected' | 'suspended';

const SUSPEND_REASON = 'This shop can no longer fulfil your order. You are refunded in full.';

async function decideStore(storeId: string, decision: StoreDecision, note: string | null, cities: string[] | null, adminUid: string) {
  const allowedFrom: Record<StoreDecision, string[]> = {
    approved: ['pending', 'suspended'],
    rejected: ['pending'],
    suspended: ['approved'],
  };
  return withTransaction(async (c) => {
    const store = await adminStores.lockStore(c, storeId, cities);
    if (!store) throw notFound('Store not found');
    if (!allowedFrom[decision].includes(store.status)) throw conflict(`A ${store.status} store cannot be ${decision}`);

    await adminStores.setStoreStatus(c, storeId, decision, note);

    // Firebase is updated inside the transaction so a failure rolls the status change back.
    if (decision === 'approved') {
      await setRoleClaims(store.ownerId, 'vendor', storeId, c);
    } else if (store.status === 'approved') {
      await setRoleClaims(store.ownerId, 'customer', null, c);
      await revokeSessions(store.ownerId);
    }

    // A suspended owner loses the Seller Hub, so nothing still at the shop would ever move. Those
    // orders and print jobs are cancelled and refunded now; a parcel already on the road stays open
    // for support to close from Orders & Delivery.
    let cancelledOrders = 0;
    let cancelledJobs = 0;
    let onTheRoad = 0;
    if (decision === 'suspended') {
      const admin = { role: 'admin' as const, uid: adminUid };
      for (const order of await adminStores.openOrdersOf(c, storeId)) {
        if (order.status === 'out_for_delivery') {
          onTheRoad += 1;
          continue;
        }
        await transitionOrder({ orderId: order.id, to: 'cancelled', actor: admin, reason: SUSPEND_REASON }, c);
        cancelledOrders += 1;
      }
      for (const job of await adminStores.openJobsOf(c, storeId)) {
        await transitionJob({ jobId: job.id, to: 'cancelled', actor: admin, reason: SUSPEND_REASON }, c);
        cancelledJobs += 1;
      }
      onTheRoad += await adminStores.jobsOnTheRoad(c, storeId);
    }
    return {
      id: storeId,
      status: decision,
      city: store.city,
      name: store.name,
      cancelledOrders,
      cancelledJobs,
      onTheRoad,
    };
  });
}

for (const decision of ['approve', 'reject', 'suspend'] as const) {
  const status: StoreDecision = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'suspended';
  adminRouter.post(`/stores/:id/${decision}`, async (req, res) => {
    const note = decision === 'approve' ? null : parse(z.object({ reason }), req.body).reason;
    const store = await decideStore(parse(uuid, req.params.id), status, note, scopeCities(adminScope(req)), currentUser(req).uid);
    // A suspended shop's stock leaves the pooled catalog right away; a reinstated one can come back.
    await bumpCatalog();
    await audit(req, `store.${decision}`, { type: 'store', id: store.id, city: store.city }, {
      name: store.name,
      reason: note,
      ...(decision === 'suspend'
        ? { cancelledOrders: store.cancelledOrders, cancelledJobs: store.cancelledJobs, onTheRoad: store.onTheRoad }
        : {}),
    });
    res.json({
      store: { id: store.id, status: store.status },
      cancelledOrders: store.cancelledOrders,
      cancelledJobs: store.cancelledJobs,
      onTheRoad: store.onTheRoad,
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Master catalog: company-wide, so writes need an admin without a regional restriction.

const PRODUCT_COLUMNS = `
  id, sku, name, category_id as "categoryId", brand, description, image_url as "imageUrl",
  mpn, mrp, gst_rate as "gstRate", hsn, specs, badges, ('our_pick' = any(badges)) as "isChoice",
  is_active as "isActive", updated_at as "updatedAt"`;

adminRouter.get('/products', requireGlobalAdmin, async (req, res) => {
  // The master catalog is one admin screen, not a customer page; it loads the whole list at once.
  const q = parse(
    pagination.extend({ limit: z.coerce.number().int().min(1).max(500).default(50), q: z.string().trim().max(80).optional() }),
    req.query,
  );
  const search = q.q ? `%${escapeLike(q.q)}%` : null;
  const { rows } = await pool.query(
    `select ${PRODUCT_COLUMNS},
            (select count(*)::int from inventory i where i.product_id = p.id and i.is_listed) as "storeCount",
            (select coalesce(sum(oi.quantity), 0)::int from order_items oi join orders o on o.id = oi.order_id
              where oi.product_id = p.id and o.status not in ('pending_payment', 'cancelled', 'expired')) as "unitsSold",
            (select coalesce(sum(oi.quantity), 0)::int from order_items oi join orders o on o.id = oi.order_id
              where oi.product_id = p.id and o.status not in ('pending_payment', 'cancelled', 'expired')
                and o.created_at >= now() - interval '30 days') as "unitsSold30d",
            coalesce(
              (select json_agg(json_build_object(
                 'storeId', s.id, 'storeName', s.name, 'city', s.city, 'price', i.price, 'stock', i.stock,
                 'aboveMrp', i.price > p.mrp,
                 'unitsSold', (select coalesce(sum(oi.quantity), 0)::int from order_items oi join orders o on o.id = oi.order_id
                                where oi.product_id = p.id and o.store_id = s.id
                                  and o.status not in ('pending_payment', 'cancelled', 'expired')),
                 'unitsHeld', (select coalesce(sum(oi.quantity), 0)::int from order_items oi join orders o on o.id = oi.order_id
                                where oi.product_id = p.id and o.store_id = s.id
                                  and o.status = 'pending_payment')
               ))
                 from inventory i join stores s on s.id = i.store_id where i.product_id = p.id and i.is_listed),
              '[]'::json
            ) as "stores",
            (select count(*)::int from product_submissions ps where ps.product_id = p.id and ps.status = 'approved') as "vendorSubmissionsCount"
       from products p
      where ($1::text is null or p.name ilike $1 or p.sku ilike $1)
      order by p.updated_at desc
      limit $2 offset $3`,
    [search, q.limit, q.offset],
  );
  res.json({ products: rows });
});

const productBody = z.object({
  sku: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{3,40}$/),
  name: z.string().trim().min(3).max(200),
  categoryId: z.string().trim().min(1),
  brand: z.string().trim().max(80).optional(),
  description: z.string().trim().max(4000).default(''),
  imageUrl: z.string().url().optional(),
  mrp: z.number().positive().max(1_000_000),
  gstRate: z.number().min(0).max(28).default(18),
  hsn: z.string().trim().regex(/^\d{4,8}$/).optional(),
  specs: z.record(z.string().max(200)).default({}),
  isActive: z.boolean().default(true),
  badges: productBadges.default([]),
});

adminRouter.post('/products', requireGlobalAdmin, async (req, res) => {
  const b = parse(productBody, req.body);
  const { rows } = await pool.query(
    `insert into products (sku, name, category_id, brand, description, image_url, mrp, gst_rate, hsn, specs, is_active, badges)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     on conflict (sku) do nothing
     returning ${PRODUCT_COLUMNS}`,
    [b.sku, b.name, b.categoryId, b.brand ?? null, b.description, b.imageUrl ?? null, b.mrp, b.gstRate, b.hsn ?? null,
      JSON.stringify(b.specs), b.isActive, b.badges],
  );
  if (!rows[0]) throw conflict(`SKU ${b.sku} already exists`);
  await bumpCatalog();
  await audit(req, 'product.create', { type: 'product', id: rows[0].id }, { sku: b.sku, name: b.name });
  res.status(201).json({ product: rows[0] });
});

adminRouter.patch('/products/:id', requireGlobalAdmin, async (req, res) => {
  const b = parse(productBody.partial().omit({ sku: true }), req.body);
  const targetId = parse(uuid, req.params.id);

  const { rows } = await pool.query(
    `update products set
       name = coalesce($2, name), category_id = coalesce($3, category_id), brand = coalesce($4, brand),
       description = coalesce($5, description), image_url = coalesce($6, image_url), mrp = coalesce($7, mrp),
       gst_rate = coalesce($8, gst_rate), hsn = coalesce($9, hsn),
       specs = coalesce(specs, '{}'::jsonb) || coalesce($10::jsonb, '{}'::jsonb),
       is_active = coalesce($11, is_active),
       badges = coalesce($12::text[], badges),
       -- New text means a stale search vector; the worker re-embeds it within a minute.
       text_embedding = case when $2::text is not null or $5::text is not null then null else text_embedding end
     where id = $1
     returning ${PRODUCT_COLUMNS}`,
    [targetId, b.name ?? null, b.categoryId ?? null, b.brand ?? null, b.description ?? null,
      b.imageUrl ?? null, b.mrp ?? null, b.gstRate ?? null, b.hsn ?? null, b.specs ? JSON.stringify(b.specs) : null,
      b.isActive ?? null, b.badges ?? null],
  );
  if (!rows[0]) throw notFound('Product not found');
  await bumpCatalog();
  await audit(req, 'product.update', { type: 'product', id: rows[0].id }, { changed: Object.keys(b) });
  // A lower MRP leaves existing shop prices alone; the admin follows up with each shop above it.
  const above = await pool.query<{ n: number }>(
    `select count(*)::int as n from inventory where product_id = $1 and is_listed and price > $2`,
    [targetId, rows[0].mrp],
  );
  res.json({ product: rows[0], offersAboveMrp: above.rows[0]?.n ?? 0 });
});

// Replace the trust badges on a product. Sending [] clears them.
adminRouter.put('/products/:id/badges', requireGlobalAdmin, async (req, res) => {
  const targetId = parse(uuid, req.params.id);
  const { badges } = parse(z.object({ badges: productBadges }), req.body);
  const { rows } = await pool.query(
    `update products set badges = $2::text[] where id = $1 returning ${PRODUCT_COLUMNS}`,
    [targetId, badges],
  );
  if (!rows[0]) throw notFound('Product not found');
  await bumpCatalog();
  await audit(req, 'product.badges', { type: 'product', id: targetId }, { badges });
  res.json({ product: rows[0] });
});

// ---------------------------------------------------------------------------------------------
// Vendor product submissions

adminRouter.get('/product-submissions', async (req, res) => {
  const q = parse(
    pagination.extend({
      status: z.enum(['pending', 'approved', 'rejected']).optional(),
      category: z.string().trim().min(1).max(60).optional(),
    }),
    req.query,
  );
  res.json({
    submissions: await listAdminSubmissions(q.status ?? null, q.limit, q.offset, scopeCities(adminScope(req)), q.category ?? null),
  });
});

adminRouter.get('/product-submissions/:id/image', async (req, res) => {
  pipeImage(res, await submissionImage(parse(uuid, req.params.id), null, scopeCities(adminScope(req))), 'private');
});

adminRouter.get('/product-submissions/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const submission = await getAdminSubmission(id, scopeCities(adminScope(req)));
  res.json({ submission, similar: await findSimilar(pool, id, scopeCities(adminScope(req))) });
});

adminRouter.post('/product-submissions/:id/approve', async (req, res) => {
  const body = parse(
    z.object({
      mergeIntoProductId: uuid.optional(),
      categoryId: z.string().trim().min(1).max(60).optional(),
      usePhoto: z.boolean().default(false),
    }),
    req.body ?? {},
  );
  if (!body.mergeIntoProductId && adminScope(req).regions !== null) {
    throw forbidden('Approving a new catalog product needs an admin with access to all regions. Merge it into an existing product instead.');
  }
  // Every region sees the catalog photo, so only an all-regions admin may replace it.
  if (body.usePhoto && adminScope(req).regions !== null) {
    throw forbidden('Replacing a catalog photo needs an admin with access to all regions.');
  }
  const submission = await approveSubmission(
    parse(uuid, req.params.id),
    body.mergeIntoProductId ?? null,
    scopeCities(adminScope(req)),
    body.categoryId ?? null,
    Boolean(body.mergeIntoProductId) && body.usePhoto,
  );
  await audit(req, 'submission.approve', { type: 'product_submission', id: submission.id, city: submission.city }, {
    name: submission.name, productId: submission.productId, merged: !!body.mergeIntoProductId, categoryId: submission.categoryId,
    toppedUp: submission.toppedUp, photoReplaced: Boolean(body.mergeIntoProductId) && body.usePhoto,
  });
  res.json({ submission: { id: submission.id, status: submission.status, productId: submission.productId, toppedUp: submission.toppedUp } });
});

adminRouter.post('/product-submissions/:id/reject', async (req, res) => {
  const body = parse(z.object({ reason }), req.body);
  const submission = await rejectSubmission(parse(uuid, req.params.id), body.reason, scopeCities(adminScope(req)));
  await audit(req, 'submission.reject', { type: 'product_submission', id: submission.id, city: submission.city }, {
    name: submission.name, reason: body.reason,
  });
  res.json({ submission: { id: submission.id, status: submission.status } });
});

// ---------------------------------------------------------------------------------------------
// Orders

adminRouter.get('/orders', async (req, res) => {
  const q = parse(
    z.object({
      status: statusList,
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).max(100_000).default(0),
    }),
    req.query,
  );
  res.json({ orders: await listAllOrders(q.status, q.limit, scopeCities(adminScope(req)), q.offset) });
});

adminRouter.post('/orders/:id/cancel', async (req, res) => {
  const body = parse(z.object({ reason }), req.body);
  const orderId = parse(uuid, req.params.id);
  const city = await orderCity(orderId);
  if (!city || !inScope(adminScope(req), city)) throw notFound('Order not found');
  const order = await transitionOrder({
    orderId,
    to: 'cancelled',
    reason: body.reason,
    actor: { role: 'admin', uid: currentUser(req).uid },
  });
  await audit(req, 'order.cancel', { type: 'order', id: orderId, city }, { reason: body.reason });
  res.json({ order });
});

// Closes a parcel the shop can no longer close itself, e.g. after a suspension or a broken code flow.
adminRouter.post('/orders/:id/deliver', async (req, res) => {
  const body = parse(z.object({ reason }), req.body);
  const orderId = parse(uuid, req.params.id);
  const city = await orderCity(orderId);
  if (!city || !inScope(adminScope(req), city)) throw notFound('Order not found');
  const order = await transitionOrder({
    orderId,
    to: 'delivered',
    reason: body.reason,
    actor: { role: 'admin', uid: currentUser(req).uid },
  });
  await audit(req, 'order.deliver', { type: 'order', id: orderId, city }, { reason: body.reason });
  res.json({ order });
});

// ---------------------------------------------------------------------------------------------
// Refunds the worker has not finished: still retrying, or given up after its last attempt.

const refundEvent = (db: Db, id: number, cities: string[] | null, lock = false) =>
  db.query<{ id: number; payload: RefundRequest; city: string | null; processed: boolean }>(
    `select x.id, x.payload, s.city, (x.processed_at is not null) as processed
       from outbox x
       left join orders o on o.id = (x.payload->>'orderId')::uuid
       left join fab_jobs j on j.id = (x.payload->>'jobId')::uuid
       left join stores s on s.id = coalesce(o.store_id, j.store_id)
      where x.id = $1 and x.topic = 'refund.requested' and ${CITY('$2')}
      ${lock ? 'for update of x' : ''}`,
    [id, cities],
  );

adminRouter.get('/refunds', async (req, res) => {
  const { rows } = await pool.query(
    `select x.id, x.attempts, x.last_error as "lastError", x.failed_at as "failedAt",
            x.next_attempt_at as "nextAttemptAt", x.created_at as "createdAt",
            (x.payload->>'amountPaise')::bigint as "amountPaise",
            o.order_number as "orderNumber", j.job_number as "jobNumber",
            coalesce(o.delivery_address, j.delivery_address)->>'fullName' as "customerName",
            s.name as "storeName", s.city
       from outbox x
       left join orders o on o.id = (x.payload->>'orderId')::uuid
       left join fab_jobs j on j.id = (x.payload->>'jobId')::uuid
       left join stores s on s.id = coalesce(o.store_id, j.store_id)
      where x.topic = 'refund.requested' and x.processed_at is null and ${CITY('$1')}
      order by x.failed_at desc nulls last, x.id
      limit 100`,
    [scopeCities(adminScope(req))],
  );
  res.json({ refunds: rows.map((row) => ({ ...row, amountPaise: Number(row.amountPaise) })) });
});

adminRouter.post('/refunds/:id/retry', async (req, res) => {
  const id = parse(z.coerce.number().int().positive(), req.params.id);
  const event = (await refundEvent(pool, id, scopeCities(adminScope(req)))).rows[0];
  if (!event || event.processed) throw notFound('Refund not found');
  await pool.query(
    `update outbox set attempts = 0, failed_at = null, last_error = null, next_attempt_at = now()
      where id = $1 and processed_at is null`,
    [id],
  );
  await audit(req, 'refund.retry', { type: 'refund', id: String(id), city: event.city });
  res.json({ ok: true });
});

// Money sent outside Razorpay (bank transfer, or a refund made in the Razorpay dashboard). The
// ledger records it under the same order or job, so the worker can never pay it out a second time.
adminRouter.post('/refunds/:id/settle', requireGlobalAdmin, async (req, res) => {
  const id = parse(z.coerce.number().int().positive(), req.params.id);
  const body = parse(z.object({ reference: z.string().trim().min(3).max(120) }), req.body);
  const settled = await withTransaction(async (c) => {
    const event = (await refundEvent(c, id, null, true)).rows[0];
    if (!event || event.processed) throw notFound('Refund not found');
    const { reference, amount } = await refundOwed(c, event.payload);
    if (amount > 0) await recordRefund(c, event.payload.paymentId, reference, amount, `manual:${body.reference}`);
    else await settleRefundStatus(c, event.payload.paymentId);
    await c.query('update outbox set processed_at = now(), failed_at = null where id = $1', [id]);
    return { city: event.city, amount };
  });
  await audit(req, 'refund.settle_manual', { type: 'refund', id: String(id), city: settled.city }, {
    reference: body.reference,
    amountPaise: settled.amount,
  });
  res.json({ ok: true, amountPaise: settled.amount });
});

// ---------------------------------------------------------------------------------------------
// Print & CNC services

adminRouter.get('/services', async (req, res) => {
  const q = parse(
    pagination.extend({ status: z.enum(['pending', 'approved', 'rejected', 'suspended']).optional() }),
    req.query,
  );
  const { rows } = await pool.query(
    `select ${LISTING_COLUMNS}, s.name as "storeName", s.city, s.status as "storeStatus", u.email as "ownerEmail"
       from service_listings l join stores s on s.id = l.store_id join users u on u.id = s.owner_id
      where ($1::listing_status is null or l.status = $1) and ${CITY('$4')}
      order by l.updated_at desc
      limit $2 offset $3`,
    [q.status ?? null, q.limit, q.offset, scopeCities(adminScope(req))],
  );
  res.json({ services: rows });
});

type ListingDecision = 'approved' | 'rejected' | 'suspended';

async function decideListing(listingId: string, decision: ListingDecision, note: string | null, cities: string[] | null) {
  const allowedFrom: Record<ListingDecision, string[]> = {
    approved: ['pending', 'suspended'],
    rejected: ['pending'],
    suspended: ['approved'],
  };
  return withTransaction(async (c) => {
    const { rows } = await c.query(
      `select l.id, l.status, l.kind, s.status as store_status, s.city
         from service_listings l join stores s on s.id = l.store_id
        where l.id = $1 and ${CITY('$2')} for update of l`,
      [listingId, cities],
    );
    const listing = rows[0];
    if (!listing) throw notFound('Service not found');
    if (!allowedFrom[decision].includes(listing.status)) throw conflict(`A ${listing.status} service cannot be ${decision}`);
    if (decision === 'approved' && listing.store_status !== 'approved') throw conflict('Approve the store before its services');
    await c.query('update service_listings set status = $2::listing_status, review_note = $3 where id = $1', [
      listingId,
      decision,
      note,
    ]);
    return { id: listingId, status: decision, city: listing.city as string, kind: listing.kind as string };
  });
}

for (const decision of ['approve', 'reject', 'suspend'] as const) {
  const status: ListingDecision = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'suspended';
  adminRouter.post(`/services/:id/${decision}`, async (req, res) => {
    const note = decision === 'approve' ? null : parse(z.object({ reason }), req.body).reason;
    const service = await decideListing(parse(uuid, req.params.id), status, note, scopeCities(adminScope(req)));
    await audit(req, `service.${decision}`, { type: 'service_listing', id: service.id, city: service.city }, { kind: service.kind, reason: note });
    res.json({ service: { id: service.id, status: service.status } });
  });
}

// ---------------------------------------------------------------------------------------------
// Print jobs

adminRouter.get('/fab-jobs', async (req, res) => {
  const q = parse(z.object({ status: fabStatusList, limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
  res.json({ jobs: await listAllJobs(q.status, q.limit, scopeCities(adminScope(req))) });
});

async function jobInScope(req: Parameters<typeof adminScope>[0], jobId: string) {
  const city = await jobCity(jobId);
  if (!city || !inScope(adminScope(req), city)) throw notFound('Job not found');
  return city;
}

adminRouter.get('/fab-jobs/:id/files/:fileId', async (req, res) => {
  const jobId = parse(uuid, req.params.id);
  await jobInScope(req, jobId);
  const file = await getJobFile(jobId, parse(uuid, req.params.fileId), { role: 'admin', uid: currentUser(req).uid });
  await streamFile(res, file);
});

adminRouter.post('/fab-jobs/:id/cancel', async (req, res) => {
  const body = parse(z.object({ reason }), req.body);
  const jobId = parse(uuid, req.params.id);
  const city = await jobInScope(req, jobId);
  const job = await transitionJob({
    jobId,
    to: 'cancelled',
    reason: body.reason,
    actor: { role: 'admin', uid: currentUser(req).uid },
  });
  await audit(req, 'fabjob.cancel', { type: 'fab_job', id: jobId, city }, { reason: body.reason });
  res.json({ job });
});
