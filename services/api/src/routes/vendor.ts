import express, { Router, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import { bumpCatalog, cacheSubscribe } from '../cache.js';
import { z } from 'zod';
import { currentUser, requireAuth } from '../auth.js';
import { config } from '../config.js';
import {
  createSubmission,
  deleteSubmission,
  listStoreSubmissions,
  pipeImage,
  saveProductImage,
  submissionImage,
  updateSubmission,
} from '../catalog/submissions.js';
import { pool } from '../db/pool.js';
import * as vendor from '../vendor/service.js';
import { storeAlertChannel, type SellerAlert } from '../vendor/alerts.js';
import { badRequest, conflict, forbidden, HttpError, notFound, parse, unprocessable } from '../errors.js';
import { consume } from '../lib/rateLimit.js';
import { acquireStream, releaseOnClose } from '../lib/streamSlots.js';
import { listStoreOrders, requestHandoverOtp, transitionOrder } from '../orders/service.js';
import { recordRiderPosition } from '../orders/tracking.js';
import { ORDER_STATUSES } from '../orders/status.js';
import { getJob, getJobFile, listStoreJobs, quoteJob, requestFabHandoverOtp, transitionJob } from '../fabrication/service.js';
import { SERVICE_KINDS } from '../fabrication/status.js';
import { streamFile } from './fabrication.js';
import { escapeLike, fabStatusList, latitude, longitude, pagination, phone, pincode, reason, statusList, uuid } from './schemas.js';

export const vendorRouter = Router();
vendorRouter.use(requireAuth);

/**
 * Fabrication jobs still use this in-memory cap. Order delivery codes are counted on the order
 * row instead (`handover_otp_attempts`), because an in-memory key can be reset by changing the
 * case of the order id and is not shared across API tasks. The id is lowercased so this cap
 * cannot be sidestepped the same way.
 */
const handoverLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => `${currentUser(req).storeId ?? 'none'}:${String(req.params.id ?? '').toLowerCase()}`,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: { code: 'too_many_attempts', message: 'Too many incorrect handover codes. Try again later.' } },
});

const gstin = z.string().trim().toUpperCase().regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Invalid GSTIN');

const applicationBody = z.object({
  name: z.string().trim().min(2).max(120),
  phone,
  gstin: gstin.optional(),
  addressLine: z.string().trim().min(5).max(300),
  city: z.string().trim().min(2).max(80),
  pincode,
  latitude,
  longitude,
  deliveryRadiusKm: z.number().min(1).max(15).default(5),
});

vendorRouter.get('/store', async (req, res) => {
  res.json({ store: await vendor.getOwnStore(currentUser(req).uid) });
});

vendorRouter.post('/applications', async (req, res) => {
  const user = currentUser(req);
  if (user.role === 'admin') throw forbidden('Admins cannot run a store');
  const store = await vendor.applyForStore(user.uid, parse(applicationBody, req.body));
  if (!store) throw conflict('You already have a store application');
  res.status(201).json({ store });
});

// Claims can be stale for up to an hour, so the store's current status is always checked in the database.
async function requireApprovedStore(req: Request, _res: Response, next: NextFunction) {
  const user = currentUser(req);
  const approvedId = await vendor.approvedStoreIdFor(user.uid);
  if (!approvedId || user.role !== 'vendor' || user.storeId !== approvedId) {
    throw forbidden('Your store is not approved yet');
  }
  next();
}

const storeId = (req: Request) => currentUser(req).storeId!;

vendorRouter.patch('/store', requireApprovedStore, async (req, res) => {
  const body = parse(
    z.object({
      isOnline: z.boolean().optional(),
      deliveryRadiusKm: z.number().min(1).max(15).optional(),
      prepMinutes: z.number().int().min(2).max(60).optional(),
      phone: phone.optional(),
    }),
    req.body,
  );
  const store = await vendor.updateStoreSettings(storeId(req), body);
  // Going offline or shrinking the radius removes this shop's stock from the pooled catalog now,
  // not when the cache happens to expire.
  if (body.isOnline !== undefined || body.deliveryRadiusKm !== undefined || body.prepMinutes !== undefined) await bumpCatalog();
  res.json({ store });
});

vendorRouter.get('/summary', requireApprovedStore, async (req, res) => {
  res.json({ summary: await vendor.storeSummary(storeId(req)) });
});

vendorRouter.get('/inventory', requireApprovedStore, async (req, res) => {
  const q = parse(pagination.extend({ q: z.string().trim().max(80).optional() }), req.query);
  const search = q.q ? `%${escapeLike(q.q)}%` : null;
  res.json({ items: await vendor.listInventory(storeId(req), search, q.limit, q.offset) });
});

vendorRouter.get('/catalog', requireApprovedStore, async (req, res) => {
  const q = parse(pagination.extend({ q: z.string().trim().max(80).optional() }), req.query);
  const search = q.q ? `%${escapeLike(q.q)}%` : null;
  res.json({ products: await vendor.listAddableProducts(storeId(req), search, q.limit, q.offset) });
});

const inventoryBody = z
  .object({
    price: z.number().positive().max(1_000_000).optional(),
    stock: z.number().int().min(0).max(100_000).optional(),
    /** Required with an absolute `stock` on an existing row: the count the vendor was looking at. */
    expectedStock: z.number().int().min(0).max(100_000).optional(),
    stockDelta: z.number().int().min(-100_000).max(100_000).optional(),
    isListed: z.boolean().optional(),
  })
  .refine((b) => !(b.stock !== undefined && b.stockDelta !== undefined), 'Send either stock or stockDelta, not both');

vendorRouter.put('/inventory/:productId', requireApprovedStore, async (req, res) => {
  const productId = parse(uuid, req.params.productId);
  const body = parse(inventoryBody, req.body);

  const mrp = await vendor.activeProductMrp(productId);
  if (mrp === null) throw notFound('Product not found');
  if (body.price !== undefined && body.price > mrp) {
    throw unprocessable('price_above_mrp', `Price cannot exceed the MRP of ₹${mrp}`);
  }

  const existing = await vendor.getInventoryRow(storeId(req), productId);
  // An admin hold keeps the listing off the website until an admin lifts it. A price hold lifts
  // itself once the price is at or under the MRP, and the listing goes back on the website.
  const hold = existing?.holdKind ?? null;
  const priceAfter = body.price ?? Number(existing?.price ?? 0);
  const liftHold = hold === 'above_mrp' && priceAfter <= mrp;
  if (hold === 'admin' && body.isListed) {
    throw conflict('An admin took this listing off the website. Reply to them under Messages to get it back.', { code: 'listing_on_hold' });
  }
  if (hold === 'above_mrp' && !liftHold && body.isListed) {
    throw unprocessable('price_above_mrp', `Lower the price to the MRP of ₹${mrp} or less to put this back on the website.`);
  }
  if (!existing && (body.price === undefined || body.stock === undefined)) {
    throw unprocessable('price_and_stock_required', 'Price and stock are required when listing a new product');
  }
  if (existing && body.stock !== undefined && body.expectedStock === undefined) {
    throw unprocessable('expected_stock_required', 'Send expectedStock with stock, or use stockDelta, so a sale in between is not overwritten');
  }

  // Existing rows are updated and only new ones inserted: an upsert would fail NOT NULL on price
  // when it is omitted. Stock is a delta, or an absolute value guarded by the count the vendor saw.
  const isListed = liftHold ? (body.isListed ?? true) : hold ? false : (body.isListed ?? null);
  const item = existing
    ? await vendor.updateInventoryRow(storeId(req), productId, { ...body, isListed, liftHold, expectedHold: hold })
    : await vendor.insertInventoryRow(storeId(req), productId, body.price!, body.stock!, body.isListed ?? true);
  if (!item) {
    if (existing) {
      throw conflict('This listing changed while you were editing (stock or an admin hold). Refresh and try again.', {
        code: 'stock_changed',
        currentStock: existing.stock,
      });
    }
    throw notFound('Inventory item not found');
  }
  await bumpCatalog();
  res.json({ item: { ...item, price: Number(item.price) } });
});

vendorRouter.delete('/inventory/:productId', requireApprovedStore, async (req, res) => {
  const productId = parse(uuid, req.params.productId);
  // Open orders still hold units of this row; deleting it would lose them when the order is
  // cancelled and the units try to come back. Unlisting keeps the row and hides it from customers.
  const openOrders = await vendor.unitsInOpenOrders(storeId(req), productId);
  if (openOrders > 0) {
    throw conflict('Open orders still include this item. Unlist it instead, and remove it once they are delivered.', {
      code: 'item_in_open_orders',
      openOrders,
    });
  }
  // Deleting and re-adding would side-step an admin hold, so held rows stay until the hold is lifted.
  if (!(await vendor.deleteInventoryRow(storeId(req), productId))) {
    if (await vendor.inventoryRowExists(storeId(req), productId)) {
      throw conflict('An admin took this listing off the website. It stays here until they lift the hold.', { code: 'listing_on_hold' });
    }
    throw notFound('Inventory item not found');
  }
  await bumpCatalog();
  res.json({ ok: true });
});

const submissionBody = z.object({
  name: z.string().trim().min(3).max(200),
  description: z.string().trim().min(10).max(4000),
  categoryId: z.string().trim().min(1).max(60),
  brand: z.string().trim().max(80).optional(),
  mpn: z.string().trim().max(60).regex(/^[A-Za-z0-9][A-Za-z0-9 ._/+#-]*$/, 'Use the part number printed on the part or its datasheet').optional().or(z.literal('')),
  mrp: z.number().positive().max(1_000_000),
  price: z.number().positive().max(1_000_000),
  stock: z.number().int().min(0).max(100_000),
  imageKey: z.string().trim().min(8).max(300),
});

const imageLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  keyGenerator: (req) => currentUser(req).storeId ?? currentUser(req).uid,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
});

// Each upload is buffered and then decoded by libvips on the shared API task, so only a few run at once.
function imageSlot(req: Request, res: Response, next: NextFunction) {
  const release = acquireStream('product-image', storeId(req), 2, 8);
  if (!release) {
    res.setHeader('Retry-After', '5');
    throw new HttpError(503, 'busy', 'Photo uploads are busy right now. Please try again in a few seconds.');
  }
  if (releaseOnClose(res, release)) next();
}

vendorRouter.post(
  '/product-images',
  requireApprovedStore,
  imageLimiter,
  imageSlot,
  express.raw({ type: 'application/octet-stream', limit: `${config.PRODUCT_IMAGE_MAX_MB}mb` }),
  async (req, res) => {
    const name = req.header('X-File-Name');
    if (!name || !Buffer.isBuffer(req.body)) throw badRequest('Send the photo as application/octet-stream with an X-File-Name header');
    let fileName: string;
    try {
      fileName = decodeURIComponent(name);
    } catch {
      throw badRequest('X-File-Name is not valid percent-encoding');
    }
    res.status(201).json(await saveProductImage(storeId(req), fileName, req.body));
  },
);

vendorRouter.get('/product-submissions', requireApprovedStore, async (req, res) => {
  res.json({ submissions: await listStoreSubmissions(storeId(req)) });
});

// Each submission or edit embeds its text and photo with Bedrock, so a shop gets a daily allowance.
async function submissionBudget(req: Request, res: Response) {
  const limit = await consume(`store:${storeId(req)}`, [
    { name: 'subs1h', seconds: 3600, max: 30 },
    { name: 'subs1d', seconds: 86_400, max: 100 },
  ]);
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfter));
    throw new HttpError(429, 'rate_limited', 'You have sent a lot of products today. Please try again later.');
  }
}

vendorRouter.post('/product-submissions', requireApprovedStore, async (req, res) => {
  await submissionBudget(req, res);
  res.status(201).json({ submission: await createSubmission(storeId(req), parse(submissionBody, req.body)) });
});

const updateSubmissionBody = submissionBody.extend({
  imageKey: z.string().trim().min(8).max(300).optional(),
});

vendorRouter.patch('/product-submissions/:id', requireApprovedStore, async (req, res) => {
  await submissionBudget(req, res);
  res.json({ submission: await updateSubmission(storeId(req), parse(uuid, req.params.id), parse(updateSubmissionBody, req.body)) });
});

vendorRouter.delete('/product-submissions/:id', requireApprovedStore, async (req, res) => {
  await deleteSubmission(storeId(req), parse(uuid, req.params.id));
  res.status(204).end();
});

vendorRouter.get('/product-submissions/:id/image', requireApprovedStore, async (req, res) => {
  pipeImage(res, await submissionImage(parse(uuid, req.params.id), storeId(req)), 'private');
});

vendorRouter.get('/orders', requireApprovedStore, async (req, res) => {
  const q = parse(
    z.object({
      status: statusList,
      limit: z.coerce.number().int().min(1).max(100).default(50),
      offset: z.coerce.number().int().min(0).max(100_000).default(0),
    }),
    req.query,
  );
  res.json({ orders: await listStoreOrders(storeId(req), q.status, q.limit, q.offset) });
});

const listingBody = z.object({
  kind: z.enum(SERVICE_KINDS),
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().max(2000).default(''),
  materials: z.array(z.string().trim().min(1).max(60)).min(1).max(20),
  maxXmm: z.number().int().min(10).max(5000),
  maxYmm: z.number().int().min(10).max(5000),
  maxZmm: z.number().int().min(1).max(5000),
  startingPrice: z.number().min(0).max(1_000_000),
  turnaroundHours: z.number().int().min(1).max(720),
});

vendorRouter.get('/services', requireApprovedStore, async (req, res) => {
  res.json({ services: await vendor.listOwnServices(storeId(req)) });
});

// Creating or changing what is offered always goes back to admin review.
vendorRouter.post('/services', requireApprovedStore, async (req, res) => {
  const b = parse(listingBody, req.body);
  const service = await vendor.upsertService(storeId(req), { ...b, materials: [...new Set(b.materials)] });
  if (!service) throw conflict('This service is suspended. Contact Spaceborn support.');
  res.status(201).json({ service });
});

vendorRouter.patch('/services/:id', requireApprovedStore, async (req, res) => {
  const b = parse(z.object({ isActive: z.boolean() }), req.body);
  const service = await vendor.setServiceActive(storeId(req), parse(uuid, req.params.id), b.isActive);
  if (!service) throw notFound('Service not found');
  res.json({ service });
});

const vendorActor = (req: Request) => {
  const user = currentUser(req);
  return { role: 'vendor' as const, uid: user.uid, storeId: user.storeId };
};

vendorRouter.get('/fab-jobs', requireApprovedStore, async (req, res) => {
  const q = parse(z.object({ status: fabStatusList, limit: z.coerce.number().int().min(1).max(100).default(50) }), req.query);
  res.json({ jobs: await listStoreJobs(storeId(req), q.status, q.limit) });
});

vendorRouter.get('/fab-jobs/:id', requireApprovedStore, async (req, res) => {
  res.json({ job: await getJob(pool, parse(uuid, req.params.id), vendorActor(req)) });
});

vendorRouter.get('/fab-jobs/:id/files/:fileId', requireApprovedStore, async (req, res) => {
  const file = await getJobFile(parse(uuid, req.params.id), parse(uuid, req.params.fileId), vendorActor(req));
  await streamFile(res, file);
});

vendorRouter.post('/fab-jobs/:id/quote', requireApprovedStore, async (req, res) => {
  const b = parse(
    z.object({
      amount: z.number().positive().max(1_000_000),
      note: z.string().trim().max(1000).optional(),
      readyInHours: z.number().int().min(1).max(720),
    }),
    req.body,
  );
  res.json({ job: await quoteJob({ jobId: parse(uuid, req.params.id), vendor: vendorActor(req), ...b }) });
});

vendorRouter.post('/fab-jobs/:id/transition', requireApprovedStore, handoverLimiter, async (req, res) => {
  const b = parse(
    z.object({
      to: z.enum(['declined', 'ready', 'out_for_delivery', 'delivered', 'cancelled']),
      reason: reason.optional(),
      otp: z.string().regex(/^\d{4}$/).optional(),
    }),
    req.body,
  );
  res.json({ job: await transitionJob({ jobId: parse(uuid, req.params.id), actor: vendorActor(req), ...b }) });
});

// Wrong guesses stay capped by handoverLimiter on the transition route, whatever the number of codes sent.
vendorRouter.post('/fab-jobs/:id/handover-otp', requireApprovedStore, async (req, res) => {
  res.json(await requestFabHandoverOtp(parse(uuid, req.params.id), vendorActor(req)));
});

// The vendor is at the door. Sending is throttled in requestHandoverOtp (45s, same code while
// it is live). Wrong guesses are counted on the order row, not by this router.
vendorRouter.post('/orders/:id/handover-otp', requireApprovedStore, async (req, res) => {
  const user = currentUser(req);
  const receipt = await requestHandoverOtp(parse(uuid, req.params.id), { role: 'vendor', uid: user.uid, storeId: user.storeId });
  res.json(receipt);
});

vendorRouter.post('/orders/:id/transition', requireApprovedStore, async (req, res) => {
  const body = parse(
    z.object({
      to: z.enum(ORDER_STATUSES),
      reason: reason.optional(),
      otp: z.string().regex(/^\d{4}$/).optional(),
      restock: z.boolean().optional(),
    }),
    req.body,
  );
  const user = currentUser(req);
  const order = await transitionOrder({
    orderId: parse(uuid, req.params.id),
    to: body.to,
    reason: body.reason,
    otp: body.otp,
    restock: body.restock,
    actor: { role: 'vendor', uid: user.uid, storeId: user.storeId },
  });
  res.json({ order });
});

// The store's own rider, out with the parcel, shares their position from the Seller Hub. Pings are
// a few per minute at most; anything faster is a runaway client, not a faster bike.
vendorRouter.post('/orders/:id/location', requireApprovedStore, async (req, res) => {
  const orderId = parse(uuid, req.params.id);
  const body = parse(z.object({ lat: latitude, lng: longitude }), req.body);
  const user = currentUser(req);
  // Counted per shop and order, so another shop sending pings for this order cannot use up its limit.
  const limit = await consume(`rider:${user.storeId}:${orderId.toLowerCase()}`, [{ name: 'rider', seconds: 60, max: 30 }]);
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfter));
    throw new HttpError(429, 'rate_limited', 'Location is being sent too often');
  }
  res.json(await recordRiderPosition(orderId, user.storeId!, body.lat, body.lng));
});

// Live alerts for this shop, as a server-sent stream: "new_order" the moment an order is paid and
// "order_cancelled" when a placed order is called off. Fed by the seller-alerts Kafka consumer group
// through a Redis channel per store, so it reaches the seller whichever API task they are on. With no
// Redis the stream says so and closes; Seller Hub keeps its 20-second refresh and asks again later.
const ALERT_PING_MS = 15_000;
const ALERT_MAX_MS = 30 * 60_000;
/** How often an open stream re-checks that the shop is still approved and owned by this seller. */
const ALERT_RECHECK_MS = 60_000;

vendorRouter.get('/alerts', requireApprovedStore, async (req, res) => {
  const release = acquireStream('alerts', storeId(req), 10, 1000);
  if (!release) throw new HttpError(429, 'rate_limited', 'Too many live alert connections are open. Close a tab and try again.');
  if (!releaseOnClose(res, release)) return;
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  let open = true;
  let ping: NodeJS.Timeout | undefined;
  let cap: NodeJS.Timeout | undefined;
  let recheck: NodeJS.Timeout | undefined;
  let unsubscribe: (() => Promise<void>) | null = null;
  const send = (event: string, data: unknown) => open && res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const close = () => {
    if (!open) return;
    open = false;
    clearInterval(ping);
    clearInterval(recheck);
    clearTimeout(cap);
    void unsubscribe?.();
    res.end();
  };
  // Listening before the subscribe, so a tab closed while it is in flight still cleans up.
  req.on('close', close);

  unsubscribe = await cacheSubscribe(storeAlertChannel(storeId(req)), (raw) => {
    try {
      const alert = JSON.parse(raw) as SellerAlert;
      send(alert.type, alert);
    } catch {
      // A malformed message is dropped; the next one still arrives.
    }
  });
  if (!open) {
    void unsubscribe?.();
    return;
  }
  if (!unsubscribe) {
    send('unavailable', { reason: 'live alerts are off' });
    close();
    return;
  }
  send('ready', { at: new Date().toISOString() });
  ping = setInterval(() => open && res.write(': ping\n\n'), ALERT_PING_MS);
  // Streams are recycled every half hour; Seller Hub reconnects on its own.
  cap = setTimeout(close, ALERT_MAX_MS);
  // A suspended shop, or a seller who lost the store, stops receiving alerts within a minute.
  const uid = currentUser(req).uid;
  const store = storeId(req);
  recheck = setInterval(() => {
    vendor
      .approvedStoreIdFor(uid)
      .then((approved) => {
        if (approved !== store) close();
      })
      .catch(() => undefined);
  }, ALERT_RECHECK_MS);
});

// What customers nearby asked the copilot for and could not get from any store close to them.
// Scoped to the shop's own delivery area so the list reads as "restock these", not city trivia.
vendorRouter.get('/demand', requireApprovedStore, async (req, res) => {
  res.json(await vendor.demandNearStore(storeId(req)));
});

const messageBody = z.object({ body: z.string().trim().min(1).max(2000) });
const messageQuery = z.object({ after: z.coerce.number().int().min(0).default(0) });

vendorRouter.get('/messages', requireApprovedStore, async (req, res) => {
  const q = parse(messageQuery, req.query);
  res.json({ messages: await vendor.listStoreMessages(storeId(req), q.after) });
});

vendorRouter.post('/messages', requireApprovedStore, async (req, res) => {
  const { body } = parse(messageBody, req.body);
  res.status(201).json({ message: await vendor.postStoreMessage(storeId(req), 'vendor', currentUser(req).uid, body) });
});
