import crypto from 'node:crypto';
import path from 'node:path';
import type pg from 'pg';
import { config } from '../config.js';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { asActor, asSystem, withActor } from '../db/actor.js';
import { ormFor } from '../db/orm.js';
import { pool, withTransaction, type Db } from '../db/pool.js';
import { fabFiles, fabJobHistory, fabJobs, payments, stores } from '../db/schema.js';
import { conflict, forbidden, HttpError, notFound, unprocessable } from '../errors.js';
import { haversineKm } from '../lib/geo.js';
import { logger } from '../logger.js';
import { enqueue } from '../outbox.js';
import type { ActorContext, DeliveryAddress } from '../orders/service.js';
import { deliveryFee, PLATFORM_FEE, toPaise } from '../orders/pricing.js';
import { createProviderOrder } from '../payments/razorpay.js';
import { storage } from '../storage.js';
import { canTransitionJob, FAB_PAID_STATUSES, FAB_PRE_PAYMENT, type FabStatus } from './status.js';

export const QUOTE_VALID_HOURS = 48;
export const MAX_FILES_PER_JOB = 10;
export const ALLOWED_EXTENSIONS = ['.stl', '.obj', '.3mf', '.step', '.stp', '.iges', '.igs', '.dxf', '.svg', '.gcode', '.nc', '.pdf'];

const round2 = (n: number) => Math.round(n * 100) / 100;

const JOB_SELECT = `
  select j.id, j.job_number as "jobNumber", j.customer_id as "customerId",
         coalesce(nullif(btrim(u.full_name), ''), j.delivery_address->>'fullName', 'Customer') as "customerName",
         coalesce(nullif(btrim(u.email), ''), '—') as "customerEmail",
         coalesce(nullif(btrim(u.phone), ''), j.delivery_address->>'phone', '—') as "customerPhone",
         j.listing_id as "listingId",
         j.store_id as "storeId", s.name as "storeName", s.phone as "storePhone", s.city as "storeCity",
         j.kind, j.material, j.quantity,
         j.notes, j.status, j.quote_amount as "quoteAmount", j.quote_note as "quoteNote",
         j.ready_in_hours as "readyInHours", j.quote_expires_at as "quoteExpiresAt", j.delivery_fee as "deliveryFee",
         j.platform_fee as "platformFee", j.grand_total as "grandTotal", j.delivery_address as "deliveryAddress",
         j.distance_km as "distanceKm",
         case when j.handover_otp_expires_at > now() then j.handover_otp end as "handoverOtp",
         j.close_reason as "closeReason",
         j.quoted_at as "quotedAt", j.paid_at as "paidAt", j.delivered_at as "deliveredAt", j.created_at as "createdAt",
         p.status as "paymentStatus",
         coalesce((
           select json_agg(json_build_object(
                    'id', f.id, 'fileName', f.file_name, 'sizeBytes', f.size_bytes,
                    'analysis', (select json_build_object('status', a.status, 'metrics', a.metrics, 'estimate', a.estimate,
                                                          'analyzedAt', a.analyzed_at)
                                   from fab_file_analysis a where a.file_id = f.id)
                  ) order by f.created_at)
             from fab_files f where f.job_id = j.id
         ), '[]'::json) as files
    from fab_jobs j
    join stores s on s.id = j.store_id
    left join users u on u.id = j.customer_id
    left join payments p on p.fab_job_id = j.id`;

export type JobView = Record<string, unknown> & {
  id: string;
  status: FabStatus;
  customerId: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  storeId: string;
  storeCity?: string;
  handoverOtp?: string;
  deliveryAddress: DeliveryAddress;
};

// The worker's per-file breakdown (mass, machine hours, material rate) is for the maker. Until the
// maker quotes, the customer gets one number: the sum of the file estimates, clearly labelled as an
// instant estimate so nobody mistakes it for the price. Once a quote exists it is dropped.
function customerView(job: JobView): JobView {
  const files = job.files;
  if (!Array.isArray(files)) return job;
  let total = 0;
  let estimated = 0;
  const stripped = files.map((file) => {
    if (!file || typeof file !== 'object') return file;
    const analysis = (file as { analysis?: Record<string, unknown> | null }).analysis;
    if (!analysis || typeof analysis !== 'object') return file;
    const { estimate, ...rest } = analysis;
    const price = (estimate as { priceInr?: unknown } | null | undefined)?.priceInr;
    if (typeof price === 'number' && Number.isFinite(price)) {
      total += price;
      estimated += 1;
    }
    return { ...(file as Record<string, unknown>), analysis: rest };
  });
  const quoted = (job as { quoteAmount?: unknown }).quoteAmount != null;
  const instantEstimateInr = !quoted && estimated > 0 ? Math.round(total) : null;
  const instantEstimatePartial = !quoted && estimated > 0 && estimated < files.length;
  const visible = job.status === 'out_for_delivery' ? job : { ...job, handoverOtp: undefined };
  return { ...visible, files: stripped, instantEstimateInr, instantEstimatePartial };
}

// Vendors only see the full address once the customer has paid and the job is theirs to deliver.
function forViewer(job: JobView, viewer: ActorContext): JobView {
  if (viewer.role === 'customer') return customerView(job);
  const { handoverOtp: _otp, ...rest } = job;
  if (viewer.role === 'vendor' && FAB_PRE_PAYMENT.includes(job.status)) {
    const { city, pincode } = job.deliveryAddress;
    const { customerEmail: _email, customerPhone: _phone, ...hidden } = rest;
    return { ...hidden, deliveryAddress: { city, pincode } } as unknown as JobView;
  }
  return rest as JobView;
}

function canView(job: JobView, viewer: ActorContext) {
  if (viewer.role === 'admin' || viewer.role === 'system') return true;
  if (viewer.role === 'vendor') return job.storeId === viewer.storeId;
  return job.customerId === viewer.uid;
}

export async function getJob(db: Db, jobId: string, viewer: ActorContext): Promise<JobView> {
  // On the shared pool the read runs as the viewer, so the job's payment shows only to its parties.
  if (db === pool) return withActor(viewer, (c) => getJobAs(c, jobId, viewer));
  return getJobAs(db, jobId, viewer);
}

async function getJobAs(db: Db, jobId: string, viewer: ActorContext): Promise<JobView> {
  const { rows } = await db.query<JobView>(`${JOB_SELECT} where j.id = $1`, [jobId]);
  const job = rows[0];
  if (!job || !canView(job, viewer)) throw notFound('Job not found');
  const history = await ormFor(db)
    .select({
      from: fabJobHistory.fromStatus,
      to: fabJobHistory.toStatus,
      actorRole: fabJobHistory.actorRole,
      note: fabJobHistory.note,
      at: fabJobHistory.createdAt,
    })
    .from(fabJobHistory)
    .where(eq(fabJobHistory.jobId, jobId))
    .orderBy(asc(fabJobHistory.createdAt));
  return forViewer({ ...job, history }, viewer);
}

export async function listCustomerJobs(customerId: string, limit: number) {
  const { rows } = await withActor({ role: 'customer', uid: customerId }, (c) =>
    c.query<JobView>(`${JOB_SELECT} where j.customer_id = $1 order by j.created_at desc limit $2`, [customerId, limit]),
  );
  return rows.map((j) => forViewer(j, { role: 'customer', uid: customerId }));
}

export async function listStoreJobs(storeId: string, statuses: FabStatus[] | null, limit: number) {
  const { rows } = await withActor({ role: 'vendor', uid: null, storeId }, (c) => c.query<JobView>(
    `${JOB_SELECT} where j.store_id = $1 and ($2::fab_job_status[] is null or j.status = any($2))
      order by j.created_at desc limit $3`,
    [storeId, statuses, limit],
  ));
  return rows.map((j) => forViewer(j, { role: 'vendor', uid: null, storeId }));
}

/** `cities` is an admin's lower-cased region list; null means every city. */
export async function listAllJobs(statuses: FabStatus[] | null, limit: number, cities: string[] | null = null) {
  const { rows } = await withActor({ role: 'admin', uid: null }, (c) => c.query<JobView>(
    `${JOB_SELECT}
      where ($1::fab_job_status[] is null or j.status = any($1))
        and ($3::text[] is null or sb_city_key(s.city) = any($3))
      order by j.created_at desc limit $2`,
    [statuses, limit, cities],
  ));
  return rows.map((j) => forViewer(j, { role: 'admin', uid: null }));
}

/** The city a job's store sits in, or null when the job does not exist. */
export async function jobCity(jobId: string): Promise<string | null> {
  const [row] = await ormFor(pool)
    .select({ city: stores.city })
    .from(fabJobs)
    .innerJoin(stores, eq(stores.id, fabJobs.storeId))
    .where(eq(fabJobs.id, jobId));
  return row?.city ?? null;
}

async function recordStatus(db: Db, jobId: string, from: FabStatus | null, to: FabStatus, actor: ActorContext, note?: string) {
  await ormFor(db)
    .insert(fabJobHistory)
    .values({ jobId, fromStatus: from, toStatus: to, actorId: actor.uid, actorRole: actor.role, note: note ?? null });
}

export function sanitizeFileName(raw: string) {
  const base = path.basename(raw.replace(/\\/g, '/')).normalize('NFKC');
  const cleaned = base.replace(/[^\w.\- ()]/g, '_').replace(/\s+/g, ' ').trim().slice(-120);
  return cleaned || 'design';
}

// Uploads not yet attached to a job, per customer per day. Each file is already capped at MAX_UPLOAD_MB.
const UNATTACHED_BYTES_PER_DAY = 500 * 1024 * 1024;

export async function saveUpload(ownerId: string, rawName: string, body: Buffer) {
  const fileName = sanitizeFileName(rawName);
  const ext = path.extname(fileName).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    throw unprocessable('file_type', `Allowed file types: ${ALLOWED_EXTENSIONS.join(', ')}`);
  }
  if (body.length === 0) throw unprocessable('file_empty', 'The file is empty');
  const [usage] = await ormFor(pool)
    .select({ stored: sql<number>`coalesce(sum(${fabFiles.sizeBytes}), 0)::bigint`.mapWith(Number) })
    .from(fabFiles)
    .where(and(eq(fabFiles.ownerId, ownerId), isNull(fabFiles.jobId), sql`${fabFiles.createdAt} > now() - interval '1 day'`));
  if ((usage?.stored ?? 0) + body.length > UNATTACHED_BYTES_PER_DAY) {
    throw conflict('You have uploaded a lot of files today that are not on a job yet. Attach them to a job or try again tomorrow.', {
      code: 'upload_quota',
    });
  }

  const key = `fab/${ownerId.replace(/[^\w-]/g, '_')}/${crypto.randomUUID()}${ext}`;
  await storage.put(key, body);
  const [file] = await ormFor(pool)
    .insert(fabFiles)
    .values({ ownerId, storageKey: key, fileName, sizeBytes: body.length })
    .returning({ id: fabFiles.id, fileName: fabFiles.fileName, sizeBytes: fabFiles.sizeBytes });
  return file!;
}

export async function getJobFile(jobId: string, fileId: string, viewer: ActorContext) {
  const [file] = await ormFor(pool)
    .select({ storageKey: fabFiles.storageKey, fileName: fabFiles.fileName, customerId: fabJobs.customerId, storeId: fabJobs.storeId })
    .from(fabFiles)
    .innerJoin(fabJobs, eq(fabJobs.id, fabFiles.jobId))
    .where(and(eq(fabFiles.id, fileId), eq(fabJobs.id, jobId)));
  const allowed =
    file &&
    (viewer.role === 'admin' ||
      (viewer.role === 'vendor' && file.storeId === viewer.storeId) ||
      (viewer.role === 'customer' && file.customerId === viewer.uid));
  if (!allowed) throw notFound('File not found');
  return { key: file.storageKey, fileName: file.fileName };
}

export interface CreateJobInput {
  customerId: string;
  listingId: string;
  material: string;
  quantity: number;
  notes: string;
  fileIds: string[];
  address: DeliveryAddress;
}

export async function createJob(input: CreateJobInput) {
  const jobId = await withTransaction(async (c) => {
    const { rows } = await c.query(
      `select l.id, l.store_id, l.kind, l.materials, s.latitude, s.longitude, s.delivery_radius_km, s.city
         from service_listings l join stores s on s.id = l.store_id
        where l.id = $1 and l.status = 'approved' and l.is_active and s.status = 'approved'
        for share of l, s`,
      [input.listingId],
    );
    const listing = rows[0];
    if (!listing) throw unprocessable('service_unavailable', 'This service is not taking jobs right now');
    if (!(listing.materials as string[]).includes(input.material)) {
      throw unprocessable('material_unavailable', 'This material is not offered by the service');
    }
    const distanceKm = haversineKm(input.address.latitude, input.address.longitude, listing.latitude, listing.longitude);
    if (distanceKm > Number(listing.delivery_radius_km)) {
      throw unprocessable('out_of_range', 'This service does not deliver to your address');
    }

    const orm = ormFor(c);
    const [inserted] = await orm
      .insert(fabJobs)
      .values({
        customerId: input.customerId,
        listingId: listing.id,
        storeId: listing.store_id,
        kind: listing.kind,
        status: 'submitted',
        material: input.material,
        quantity: input.quantity,
        notes: input.notes,
        deliveryAddress: input.address,
        distanceKm: round2(distanceKm),
      })
      .returning({ id: fabJobs.id });
    const id = inserted!.id;

    const attached = await orm
      .update(fabFiles)
      .set({ jobId: id })
      .where(and(inArray(fabFiles.id, input.fileIds), eq(fabFiles.ownerId, input.customerId), isNull(fabFiles.jobId)))
      .returning({ id: fabFiles.id });
    if (attached.length !== new Set(input.fileIds).size) {
      throw conflict('One or more files are missing or already attached to another job');
    }
    await recordStatus(c, id, null, 'submitted', { role: 'customer', uid: input.customerId });
    await enqueue(c, 'fab_job.submitted', { jobId: id, storeId: listing.store_id });
    // Its own outbox row, so a broker outage retries the analysis without re-sending the vendor email.
    await enqueue(c, 'fab_job.analyze', { jobId: id });
    return id;
  });
  return getJob(pool, jobId, { role: 'customer', uid: input.customerId });
}

export interface QuoteInput {
  jobId: string;
  vendor: ActorContext;
  amount: number;
  note?: string;
  readyInHours: number;
}

export async function quoteJob(input: QuoteInput) {
  await withTransaction(async (c) => {
    const orm = ormFor(c);
    const [job] = await orm
      .select({ id: fabJobs.id, status: sql<FabStatus>`${fabJobs.status}`, storeId: fabJobs.storeId })
      .from(fabJobs)
      .where(eq(fabJobs.id, input.jobId))
      .for('update');
    if (!job || job.storeId !== input.vendor.storeId) throw notFound('Job not found');
    if (!canTransitionJob(job.status, 'quoted', 'vendor')) throw conflict(`A ${job.status} job cannot be quoted`);
    await orm
      .update(fabJobs)
      .set({
        status: 'quoted',
        quoteAmount: input.amount,
        quoteNote: input.note ?? null,
        readyInHours: input.readyInHours,
        quotedAt: sql`now()`,
        quoteExpiresAt: sql`now() + make_interval(hours => ${QUOTE_VALID_HOURS})`,
      })
      .where(eq(fabJobs.id, job.id));
    await recordStatus(c, job.id, job.status, 'quoted', input.vendor, `Quoted ₹${input.amount}`);
    await enqueue(c, 'fab_job.status_changed', { jobId: job.id, from: job.status, to: 'quoted' });
  });
  return getJob(pool, input.jobId, input.vendor);
}

async function jobPayment(jobId: string) {
  const [payment] = await asSystem((c) => ormFor(c)
    .select({
      provider: payments.provider,
      providerOrderId: payments.providerOrderId,
      amountPaise: payments.amountPaise,
      status: payments.status,
    })
    .from(payments)
    .where(eq(payments.fabJobId, jobId)));
  return (
    payment && { ...payment, currency: 'INR', keyId: payment.provider === 'razorpay' ? (config.RAZORPAY_KEY_ID ?? null) : null }
  );
}

/** `seenQuote` is the amount on the customer's screen; a quote the maker changed since is not accepted. */
export async function acceptQuote(jobId: string, customerId: string, seenQuote?: number) {
  const customer: ActorContext = { role: 'customer', uid: customerId };
  const grandTotal = await withTransaction(async (c) => {
    const { rows } = await c.query(
      `select id, status, customer_id, quote_amount, distance_km, grand_total, quote_expires_at < now() as expired
         from fab_jobs where id = $1 for update`,
      [jobId],
    );
    const job = rows[0];
    if (!job || job.customer_id !== customerId) throw notFound('Job not found');
    if (job.status === 'pending_payment') return Number(job.grand_total);
    if (!canTransitionJob(job.status, 'pending_payment', 'customer')) throw conflict(`A ${job.status} job cannot be accepted`);
    if (job.expired) throw conflict('This quote has expired. Ask the vendor for a new quote.');

    const quote = Number(job.quote_amount);
    if (seenQuote !== undefined && toPaise(seenQuote) !== toPaise(quote)) {
      throw new HttpError(409, 'quote_changed', `The maker changed the quote to ₹${quote.toFixed(2)}. Check it and accept again.`);
    }
    const fee = deliveryFee(quote, Number(job.distance_km));
    const total = round2(quote + fee + PLATFORM_FEE);
    await ormFor(c)
      .update(fabJobs)
      .set({ status: 'pending_payment', deliveryFee: fee, platformFee: PLATFORM_FEE, grandTotal: total })
      .where(eq(fabJobs.id, job.id));
    await recordStatus(c, job.id, job.status, 'pending_payment', customer, 'Quote accepted');
    return total;
  });

  if (!(await jobPayment(jobId))) {
    try {
      const amountPaise = toPaise(grandTotal);
      const providerOrderId =
        config.paymentsMode === 'razorpay' ? (await createProviderOrder(jobId, amountPaise)).providerOrderId : `mock_fab_${jobId}`;
      await asSystem((c) => ormFor(c)
        .insert(payments)
        .values({ fabJobId: jobId, provider: config.paymentsMode, providerOrderId, amountPaise })
        .onConflictDoNothing({ target: payments.fabJobId }));
    } catch (err) {
      logger.error({ err, jobId }, 'could not create payment for fabrication job');
      throw new HttpError(502, 'payment_unavailable', 'Payments are temporarily unavailable. Please try again.');
    }
  }
  return { job: await getJob(pool, jobId, customer), payment: await jobPayment(jobId) };
}

export async function markFabPaid(c: pg.PoolClient, jobId: string, paymentId: string, providerPaymentId: string, amountPaise: number) {
  const orm = ormFor(c);
  const [row] = await orm.select({ status: fabJobs.status }).from(fabJobs).where(eq(fabJobs.id, jobId));
  const status = row?.status as FabStatus;
  const system: ActorContext = { role: 'system', uid: null };

  if (status === 'pending_payment') {
    await orm.update(payments).set({ status: 'captured', providerPaymentId }).where(eq(payments.id, paymentId));
    await orm
      .update(fabJobs)
      .set({ status: 'in_production', paidAt: sql`now()`, quoteExpiresAt: null })
      .where(eq(fabJobs.id, jobId));
    await recordStatus(c, jobId, 'pending_payment', 'in_production', system, 'Payment received');
    await enqueue(c, 'fab_job.paid', { jobId });
    return;
  }
  await orm.update(payments).set({ status: 'refund_pending', providerPaymentId }).where(eq(payments.id, paymentId));
  await enqueue(c, 'refund.requested', { paymentId, jobId, providerPaymentId, amountPaise });
  logger.warn({ jobId, status }, 'payment captured for inactive fabrication job, refund queued');
}

export interface JobTransitionInput {
  jobId: string;
  to: FabStatus;
  actor: ActorContext;
  reason?: string;
  otp?: string;
}

const FAB_OTP_TTL_MINUTES = 10;
const FAB_OTP_MAX_ATTEMPTS = 5;

export async function transitionJob(input: JobTransitionInput, db?: pg.PoolClient) {
  const run = async (c: pg.PoolClient) => {
    await asActor(c, input.actor);
    const { rows } = await c.query(
      `select j.id, j.status, j.customer_id, j.store_id, j.handover_otp,
              (j.handover_otp is not null and j.handover_otp_expires_at > now()) as otp_live,
              p.id as payment_id, p.status as payment_status, p.provider_payment_id, p.amount_paise
         from fab_jobs j left join payments p on p.fab_job_id = j.id
        where j.id = $1
        for update of j`,
      [input.jobId],
    );
    const job = rows[0];
    const { actor } = input;
    if (!job) throw notFound('Job not found');
    if (actor.role === 'customer' && job.customer_id !== actor.uid) throw notFound('Job not found');
    if (actor.role === 'vendor' && job.store_id !== actor.storeId) throw notFound('Job not found');

    const from = job.status as FabStatus;
    if (!canTransitionJob(from, input.to, actor.role)) throw conflict(`Job cannot move from ${from} to ${input.to}`);
    if (input.to === 'delivered' && actor.role === 'admin') {
      // Support closes a delivery the shop cannot (suspended, or out of delivery codes).
      if (!input.reason) throw unprocessable('reason_required', 'Say why support is marking this delivered');
    } else if (input.to === 'delivered') {
      const code = typeof job.handover_otp === 'string' ? job.handover_otp : '';
      if (!code || !job.otp_live) throw conflict('The delivery code is not active. Send a new one to the customer from the job card.');
      const otp = input.otp ?? '';
      const matches = otp.length === code.length && crypto.timingSafeEqual(Buffer.from(otp), Buffer.from(code));
      if (!matches) {
        // Burning the code restarts the clock, so the next one waits out FAB_OTP_BURN_WAIT_SECONDS.
        await c.query(
          `update fab_jobs
              set handover_otp_attempts = handover_otp_attempts + 1,
                  handover_otp = case when handover_otp_attempts + 1 >= $2 then null else handover_otp end,
                  handover_otp_expires_at = case when handover_otp_attempts + 1 >= $2 then null else handover_otp_expires_at end,
                  handover_otp_sent_at = case when handover_otp_attempts + 1 >= $2 then now() else handover_otp_sent_at end
            where id = $1`,
          [job.id, FAB_OTP_MAX_ATTEMPTS],
        );
        return 'mismatch' as const;
      }
    }
    const closing = input.to === 'cancelled' || input.to === 'declined';
    if (closing && actor.role !== 'customer' && !input.reason) {
      throw unprocessable('reason_required', 'A reason is required');
    }

    await c.query(
      `update fab_jobs set status = $2::fab_job_status,
              delivered_at = case when $2::fab_job_status = 'delivered' then now() else delivered_at end,
              close_reason = case when $2::fab_job_status in ('cancelled', 'declined', 'expired') then $3 else close_reason end,
              quote_expires_at = case when $2::fab_job_status in ('cancelled', 'declined', 'expired') then null else quote_expires_at end
        where id = $1`,
      [job.id, input.to, input.reason ?? (closing ? 'Cancelled by customer' : null)],
    );
    await recordStatus(c, job.id, from, input.to, actor, input.reason);

    if (input.to === 'cancelled' && FAB_PAID_STATUSES.includes(from) && job.payment_status === 'captured') {
      await ormFor(c).update(payments).set({ status: 'refund_pending' }).where(eq(payments.id, job.payment_id));
      await enqueue(c, 'refund.requested', {
        paymentId: job.payment_id,
        jobId: job.id,
        providerPaymentId: job.provider_payment_id,
        amountPaise: job.amount_paise,
      });
    }
    if (input.to === 'out_for_delivery') {
      await c.query(
        `update fab_jobs
            set handover_otp = $2,
                handover_otp_sent_at = now(),
                handover_otp_expires_at = now() + make_interval(mins => $3),
                handover_otp_attempts = 0,
                handover_otp_mints = handover_otp_mints + 1
          where id = $1`,
        [job.id, crypto.randomInt(1000, 10000).toString(), FAB_OTP_TTL_MINUTES],
      );
    }
    await enqueue(c, 'fab_job.status_changed', { jobId: job.id, from, to: input.to });
    return 'ok' as const;
  };
  const outcome = db ? await run(db) : await withTransaction(run);
  if (outcome === 'mismatch') throw forbidden('Handover code does not match');
  return getJob(db ?? pool, input.jobId, input.actor);
}

const FAB_OTP_RESEND_SECONDS = 45;
// Same limits as catalogue orders: the first code (sent when the rider leaves) plus two fresh ones,
// and a 15-minute wait after five wrong guesses, so a 4-digit code cannot be walked.
const FAB_OTP_MAX_MINTS = 3;
const FAB_OTP_BURN_WAIT_SECONDS = 15 * 60;

// The code is first sent when the rider leaves. A ride longer than its life, or five wrong guesses,
// needs a fresh one at the door. A live code is re-sent as it is; the vendor never sees it.
export async function requestFabHandoverOtp(jobId: string, actor: ActorContext) {
  return withTransaction(async (c) => {
    const { rows } = await c.query<{
      id: string;
      status: FabStatus;
      store_id: string;
      handover_otp: string | null;
      otp_live: boolean;
      attempts: number;
      mints: number;
      sent_at: Date | null;
      resend_in: number | null;
    }>(
      `select id, status, store_id, handover_otp, handover_otp_attempts as attempts, handover_otp_mints as mints,
              (handover_otp is not null and handover_otp_expires_at > now()) as otp_live,
              handover_otp_sent_at as sent_at,
              greatest(0, ceil(extract(epoch from (handover_otp_sent_at + make_interval(secs => $2) - now()))))::int as resend_in
         from fab_jobs where id = $1 for update`,
      [jobId, FAB_OTP_RESEND_SECONDS],
    );
    const job = rows[0];
    if (!job || actor.role !== 'vendor' || job.store_id !== actor.storeId) throw notFound('Job not found');
    if (job.status !== 'out_for_delivery') throw conflict('The delivery code can be sent once the job is out for delivery');
    const burned = !job.otp_live && job.attempts >= FAB_OTP_MAX_ATTEMPTS;
    if (burned && job.sent_at) {
      const wait = Math.ceil((job.sent_at.getTime() + FAB_OTP_BURN_WAIT_SECONDS * 1000 - Date.now()) / 1000);
      if (wait > 0) throw conflict(`Too many wrong codes. Wait ${wait}s before sending a new one.`, { retryAfterSeconds: wait });
    }
    if (job.resend_in && job.resend_in > 0) {
      throw conflict(`A code was just sent. Try again in ${job.resend_in}s`, { retryAfterSeconds: job.resend_in });
    }
    const reusing = Boolean(job.otp_live && job.handover_otp);
    if (!reusing && job.mints >= FAB_OTP_MAX_MINTS) {
      throw conflict('This job has had too many delivery codes. Contact support.');
    }
    const code = reusing && job.handover_otp ? job.handover_otp : crypto.randomInt(1000, 10000).toString();
    const stamped = await c.query<{ sent_at: Date; expires_at: Date }>(
      `update fab_jobs
          set handover_otp = $2,
              handover_otp_sent_at = now(),
              handover_otp_expires_at = case when $4 then handover_otp_expires_at else now() + make_interval(mins => $3) end,
              handover_otp_attempts = case when $4 then handover_otp_attempts else 0 end,
              handover_otp_mints = case when $4 then handover_otp_mints else handover_otp_mints + 1 end
        where id = $1
        returning handover_otp_sent_at as sent_at, handover_otp_expires_at as expires_at`,
      [job.id, code, FAB_OTP_TTL_MINUTES, reusing],
    );
    const row = stamped.rows[0]!;
    return { jobId: job.id, sentAt: row.sent_at.toISOString(), expiresAt: row.expires_at.toISOString() };
  });
}

export async function expireQuotes(batchSize = 50): Promise<number> {
  return withTransaction(async (c) => {
    const { rows } = await c.query<{ id: string; status: FabStatus }>(
      `select id, status from fab_jobs
        where status in ('quoted', 'pending_payment') and quote_expires_at < now()
        order by quote_expires_at limit $1
        for update skip locked`,
      [batchSize],
    );
    for (const { id, status } of rows) {
      await ormFor(c)
        .update(fabJobs)
        .set({ status: 'expired', quoteExpiresAt: null, closeReason: 'Quote expired' })
        .where(eq(fabJobs.id, id));
      await recordStatus(c, id, status, 'expired', { role: 'system', uid: null }, 'Quote expired');
    }
    return rows.length;
  });
}

// The stored file goes first and the row after, one file at a time. A failed storage delete keeps
// the row, so the next sweep tries again instead of losing track of the file. The row stays locked
// meanwhile, so a job cannot claim the upload while its file is being deleted.
export async function removeOrphanFiles(olderThanHours = 24, batchSize = 50): Promise<number> {
  let removed = 0;
  for (let n = 0; n < batchSize; n++) {
    const outcome = await withTransaction(async (c) => {
      const { rows } = await c.query<{ id: string; storage_key: string }>(
        `select id, storage_key from fab_files
          where job_id is null and created_at < now() - make_interval(hours => $1)
          order by created_at limit 1
          for update skip locked`,
        [olderThanHours],
      );
      const row = rows[0];
      if (!row) return 'none' as const;
      try {
        await storage.remove(row.storage_key);
      } catch (err) {
        logger.warn({ err, key: row.storage_key }, 'orphan file delete failed, will retry');
        return 'failed' as const;
      }
      await c.query('delete from fab_files where id = $1', [row.id]);
      return 'removed' as const;
    });
    if (outcome !== 'removed') break;
    removed += 1;
  }
  return removed;
}
