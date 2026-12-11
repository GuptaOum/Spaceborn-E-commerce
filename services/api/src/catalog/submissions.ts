import crypto from 'node:crypto';
import path from 'node:path';
import type { Response } from 'express';
import sharp from 'sharp';
import { bumpCatalog } from '../cache.js';
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db as orm, ormFor } from '../db/orm.js';
import { pool, withTransaction, type Db } from '../db/pool.js';
import { categories, inventory, products, productSubmissions as ps, stores, users } from '../db/schema.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { logger } from '../logger.js';
import { storage } from '../storage.js';
import { cosine, embedImage, embedText, fromPgVector, toPgVector } from './embeddings.js';

export const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
const DUPLICATE_SCORE = 0.82;
const MIN_SCORE = 0.35;
const IMAGE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function imageContentType(key: string) {
  return IMAGE_TYPES[path.extname(key).toLowerCase()] ?? 'application/octet-stream';
}

/** Longest side after normalisation. Bedrock Titan rejects large phone photos ("exceeds max pixels"). */
export const IMAGE_MAX_SIDE = 1280;
const IMAGE_MAX_INPUT_PIXELS = 50_000_000;
const DECODABLE_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif']);

/**
 * Decode, auto-rotate (EXIF), downscale and re-encode as JPEG. This also strips metadata and
 * guarantees the bytes really are an image, whatever the extension claimed.
 */
export async function normaliseProductImage(body: Buffer): Promise<Buffer> {
  // An 8 MB file can still decode to gigabytes (a tiny PNG of 50k x 50k pixels), so the header is
  // checked before decoding and libvips is told to refuse anything larger.
  let meta: sharp.Metadata;
  try {
    meta = await sharp(body).metadata();
  } catch (err) {
    logger.warn({ err }, 'product image header could not be read');
    throw unprocessable('image_unreadable', 'That file is not a readable photo. Try a JPG or PNG.');
  }
  if (!meta.format || !DECODABLE_FORMATS.has(meta.format)) {
    throw unprocessable('image_unreadable', 'That file is not a readable photo. Try a JPG or PNG.');
  }
  if (!meta.width || !meta.height || meta.width * meta.height > IMAGE_MAX_INPUT_PIXELS) {
    throw unprocessable('image_too_large', 'That photo is too large. Use one under 50 megapixels.');
  }
  try {
    return await sharp(body, { failOn: 'error', animated: false, limitInputPixels: IMAGE_MAX_INPUT_PIXELS })
      .rotate()
      .resize({ width: IMAGE_MAX_SIDE, height: IMAGE_MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 85, mozjpeg: true })
      .toBuffer();
  } catch (err) {
    logger.warn({ err }, 'product image could not be decoded');
    throw unprocessable('image_unreadable', 'That file is not a readable photo. Try a JPG or PNG.');
  }
}

export async function saveProductImage(storeId: string, rawName: string, body: Buffer) {
  const base = path.basename(rawName.replace(/\\/g, '/')).normalize('NFKC');
  const ext = path.extname(base).toLowerCase();
  if (!IMAGE_EXTENSIONS.includes(ext)) {
    throw unprocessable('file_type', `Product photos must be ${IMAGE_EXTENSIONS.join(', ')}`);
  }
  if (body.length < 32) throw unprocessable('file_empty', 'The image is empty');
  const normalised = await normaliseProductImage(body);
  const key = `submissions/${storeId}/${crypto.randomUUID()}.jpg`;
  await storage.put(key, normalised);
  return { imageKey: key, bytes: normalised.length };
}

async function readStored(key: string): Promise<Buffer> {
  const stream = await storage.get(key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function ownImageKey(storeId: string, imageKey: string) {
  const prefix = `submissions/${storeId}/`;
  if (!imageKey.startsWith(prefix) || imageKey.includes('..') || imageKey.includes('\\')) {
    throw unprocessable('image_invalid', 'Upload the product photo again');
  }
}

export interface SubmissionInput {
  name: string;
  description: string;
  categoryId: string;
  brand?: string;
  /** Manufacturer part number, when the vendor knows it. */
  mpn?: string;
  mrp: number;
  price: number;
  stock: number;
  imageKey: string;
}

const submissionFields = {
  id: ps.id,
  storeId: ps.storeId,
  name: ps.name,
  description: ps.description,
  categoryId: ps.categoryId,
  brand: ps.brand,
  mpn: ps.mpn,
  mrp: ps.mrp,
  price: ps.price,
  stock: ps.stock,
  status: ps.status,
  reviewNote: ps.reviewNote,
  productId: ps.productId,
  imageKey: ps.imageKey,
  createdAt: ps.createdAt,
  updatedAt: ps.updatedAt,
  // Qualified by hand: Drizzle drops the table name in one-table selects (see storefront/service.ts).
  categoryName: sql<string | null>`(select c.name from categories c where c.id = "product_submissions"."category_id")`,
};

const vector = (v: string | null) => (v === null ? null : sql`${v}::vector`);

/** Admin region limit on the store a submission came from; null means every city. */
const inCities = (cities: CityScope): SQL | undefined =>
  cities ? inArray(sql`sb_city_key(${stores.city})`, cities) : undefined;

function present<T extends { mrp: number; price: number; imageKey?: string | null }>(row: T) {
  const { imageKey, ...rest } = row;
  return { ...rest, mrp: Number(row.mrp), price: Number(row.price), hasImage: Boolean(imageKey) };
}

// Only categories the admin shows on the website can take new products; a product in a hidden one
// would be approved and still never appear.
async function requireCategory(db: Db, categoryId: string) {
  const [category] = await ormFor(db)
    .select({ isVisible: categories.isVisible })
    .from(categories)
    .where(eq(categories.id, categoryId));
  if (!category) throw unprocessable('unknown_category', 'Pick a category from the list');
  if (!category.isVisible) throw unprocessable('category_hidden', 'That category is not on the website right now. Pick another one.');
}

async function vectorsFor(input: SubmissionInput) {
  const text = await embedText(`${input.name}\n${input.description}`);
  let image: Awaited<ReturnType<typeof embedImage>> = null;
  try {
    image = await embedImage(await readStored(input.imageKey));
  } catch (err) {
    logger.warn({ err, key: input.imageKey }, 'could not read product image for embedding');
    throw unprocessable('image_missing', 'Upload the product photo again');
  }
  return { text, image };
}

export async function createSubmission(storeId: string, input: SubmissionInput) {
  if (input.price > input.mrp) throw unprocessable('price_above_mrp', 'Price cannot exceed the MRP');
  ownImageKey(storeId, input.imageKey);
  await requireCategory(pool, input.categoryId);
  const { text, image } = await vectorsFor(input);
  const [row] = await orm
    .insert(ps)
    .values({
      storeId,
      name: input.name,
      description: input.description,
      categoryId: input.categoryId,
      brand: input.brand ?? null,
      mpn: input.mpn || null,
      mrp: input.mrp,
      price: input.price,
      stock: input.stock,
      imageKey: input.imageKey,
      textEmbedding: vector(toPgVector(text.vector)),
      embeddingModel: text.model,
      imageEmbedding: vector(image ? toPgVector(image.vector) : null),
      imageEmbeddingModel: image?.model ?? null,
    })
    .returning(submissionFields);
  return present(row!);
}

export type UpdateSubmissionInput = Omit<SubmissionInput, 'imageKey'> & { imageKey?: string };

export async function updateSubmission(storeId: string, id: string, input: UpdateSubmissionInput) {
  if (input.price > input.mrp) throw unprocessable('price_above_mrp', 'Price cannot exceed the MRP');
  await requireCategory(pool, input.categoryId);
  const text = await embedText(`${input.name}\n${input.description}`);
  let imageVector: string | null = null;
  let imageModel: string | null = null;

  if (input.imageKey) {
    ownImageKey(storeId, input.imageKey);
    try {
      const img = await embedImage(await readStored(input.imageKey));
      imageVector = img ? toPgVector(img.vector) : null;
      imageModel = img?.model ?? null;
    } catch (err) {
      logger.warn({ err, key: input.imageKey }, 'could not read product image for embedding');
      throw unprocessable('image_missing', 'Upload the product photo again');
    }
  }

  const [row] = await orm
    .update(ps)
    .set({
      name: input.name,
      description: input.description,
      categoryId: input.categoryId,
      brand: input.brand ?? null,
      mrp: input.mrp,
      price: input.price,
      stock: input.stock,
      mpn: input.mpn || null,
      textEmbedding: vector(toPgVector(text.vector)),
      embeddingModel: text.model,
      // A new photo brings its own vector; without one the stored photo and vector stay.
      ...(input.imageKey && { imageKey: input.imageKey, imageEmbedding: vector(imageVector), imageEmbeddingModel: imageModel }),
      reviewNote: null,
      status: 'pending',
    })
    .where(and(eq(ps.id, id), eq(ps.storeId, storeId), inArray(ps.status, ['pending', 'rejected'])))
    .returning(submissionFields);
  if (!row) throw notFound('Submission not found');
  return present(row);
}

export async function listStoreSubmissions(storeId: string) {
  const rows = await orm.select(submissionFields).from(ps).where(eq(ps.storeId, storeId)).orderBy(desc(ps.createdAt));
  return rows.map(present);
}

export async function deleteSubmission(storeId: string, id: string) {
  const deleted = await orm
    .delete(ps)
    .where(and(eq(ps.id, id), eq(ps.storeId, storeId), eq(ps.status, 'pending')))
    .returning({ id: ps.id });
  if (!deleted.length) throw notFound('Submission not found');
}

/** Cities are a lower-cased admin region list; null means no regional restriction. */
export type CityScope = string[] | null;
const CITY_FILTER = `($CITIES::text[] is null or sb_city_key(st.city) = any($CITIES))`;
const cityFilter = (param: number) => CITY_FILTER.replaceAll('$CITIES', `$${param}`);

export async function submissionImage(id: string, storeId: string | null, cities: CityScope = null) {
  const [row] = await orm
    .select({ imageKey: ps.imageKey })
    .from(ps)
    .innerJoin(stores, eq(stores.id, ps.storeId))
    .where(and(eq(ps.id, id), storeId ? eq(ps.storeId, storeId) : undefined, inCities(cities)));
  if (!row) throw notFound('Image not found');
  return { key: row.imageKey, stream: await storage.get(row.imageKey) };
}

export interface SimilarMatch {
  kind: 'catalog' | 'submission';
  id: string;
  name: string;
  sku: string | null;
  city: string | null;
  mpn: string | null;
  /** Same manufacturer part number as the proposal: the same component whatever the photo says. */
  mpnMatch: boolean;
  score: number;
  textScore: number;
  imageScore: number | null;
  nameScore: number;
  likelyDuplicate: boolean;
}

interface ScoredRow {
  id: string;
  name: string;
  description: string;
  sku?: string | null;
  city?: string | null;
  mpn?: string | null;
  mpnMatch?: boolean;
  nameSim?: number | string | null;
  textScore?: number | string | null;
  imageScore?: number | string | null;
  text_embedding: unknown;
  embedding_model: string | null;
  image_embedding: unknown;
  image_embedding_model: string | null;
  kind: 'catalog' | 'submission';
}

function scoreRow(
  row: ScoredRow,
  text: { vector: number[]; model: string },
  image: { vector: number[]; model: string } | null,
): SimilarMatch | null {
  const storedText = row.embedding_model === text.model ? fromPgVector(row.text_embedding) : null;
  const textScore = row.textScore != null ? Number(row.textScore) : storedText ? cosine(text.vector, storedText) : 0;
  const storedImage = image && row.image_embedding_model === image.model ? fromPgVector(row.image_embedding) : null;
  const imageScore = row.imageScore != null ? Number(row.imageScore) : storedImage ? cosine(image!.vector, storedImage) : null;
  const nameSim = Number(row.nameSim ?? 0);
  const mpnMatch = Boolean(row.mpnMatch);
  const score = mpnMatch ? 1 : Math.max(textScore, imageScore ?? 0, nameSim);
  if (score < MIN_SCORE) return null;
  return {
    kind: row.kind,
    id: row.id,
    name: row.name,
    sku: row.sku ?? null,
    city: row.city ?? null,
    mpn: row.mpn ?? null,
    mpnMatch,
    score: Math.round(score * 1000) / 1000,
    textScore: Math.round(textScore * 1000) / 1000,
    imageScore: imageScore == null ? null : Math.round(imageScore * 1000) / 1000,
    nameScore: Math.round(nameSim * 1000) / 1000,
    likelyDuplicate: mpnMatch || score >= DUPLICATE_SCORE || nameSim >= 0.85,
  };
}

export async function findSimilar(db: Db, submissionId: string, cities: CityScope = null): Promise<SimilarMatch[]> {
  const { rows } = await db.query(
    `select name, description, mpn_key, text_embedding, embedding_model, image_embedding, image_embedding_model
       from product_submissions where id = $1`,
    [submissionId],
  );
  const sub = rows[0];
  if (!sub) throw notFound('Submission not found');
  let textVec = sub.embedding_model ? fromPgVector(sub.text_embedding) : null;
  let textModel = sub.embedding_model as string | null;
  if (!textVec || !textModel) {
    const embedded = await embedText(`${sub.name}\n${sub.description}`);
    textVec = embedded.vector;
    textModel = embedded.model;
  }
  const imageVec = fromPgVector(sub.image_embedding);
  const text = { vector: textVec, model: textModel };
  const image = imageVec && sub.image_embedding_model ? { vector: imageVec, model: sub.image_embedding_model as string } : null;

  const vector = toPgVector(text.vector);
  const imageVector = image ? toPgVector(image.vector) : null;
  // `<=>` is pgvector cosine distance, so the HNSW indexes on text_embedding / image_embedding do the ranking.
  const byVector = await db.query<ScoredRow>(
    `select p.id, p.sku, p.name, p.description, null::text as city, 'catalog'::text as kind,
            similarity(p.name, $2) as "nameSim",
            1 - (p.text_embedding <=> $1::vector) as "textScore",
            p.text_embedding, p.embedding_model, p.image_embedding, p.image_embedding_model
       from products p
      where p.is_active and p.embedding_model = $3 and p.text_embedding is not null
      order by p.text_embedding <=> $1::vector
      limit 8`,
    [vector, sub.name, text.model],
  );
  const byTitle = await db.query<ScoredRow>(
    `select p.id, p.sku, p.name, p.description, null::text as city, 'catalog'::text as kind,
            similarity(p.name, $1) as "nameSim",
            p.text_embedding, p.embedding_model, p.image_embedding, p.image_embedding_model
       from products p
      where p.is_active
      order by similarity(p.name, $1) desc
      limit 8`,
    [sub.name],
  );
  const pendingByVector = await db.query<ScoredRow>(
    `select s.id, null::text as sku, s.name, s.description, st.city, 'submission'::text as kind,
            similarity(s.name, $3) as "nameSim",
            1 - (s.text_embedding <=> $1::vector) as "textScore",
            s.text_embedding, s.embedding_model, s.image_embedding, s.image_embedding_model
       from product_submissions s join stores st on st.id = s.store_id
      where s.status = 'pending' and s.id <> $2 and s.embedding_model = $4 and s.text_embedding is not null
        and ($5::text[] is null or sb_city_key(st.city) = any($5::text[]))
      order by s.text_embedding <=> $1::vector
      limit 8`,
    [vector, submissionId, sub.name, text.model, cities],
  );
  const pendingByTitle = await db.query<ScoredRow>(
    `select s.id, null::text as sku, s.name, s.description, st.city, 'submission'::text as kind,
            similarity(s.name, $1) as "nameSim",
            s.text_embedding, s.embedding_model, s.image_embedding, s.image_embedding_model
       from product_submissions s join stores st on st.id = s.store_id
      where s.status = 'pending' and s.id <> $2
        and ($3::text[] is null or sb_city_key(st.city) = any($3::text[]))
      order by similarity(s.name, $1) desc
      limit 8`,
    [sub.name, submissionId, cities],
  );
  let byMpn: { rows: ScoredRow[] } = { rows: [] };
  if (sub.mpn_key) {
    byMpn = await db.query<ScoredRow>(
      `select p.id, p.sku, p.name, p.description, null::text as city, 'catalog'::text as kind, p.mpn, true as "mpnMatch",
              similarity(p.name, $2) as "nameSim",
              p.text_embedding, p.embedding_model, p.image_embedding, p.image_embedding_model
         from products p
        where p.is_active and p.mpn_key = $1
       union all
       select s.id, null::text, s.name, s.description, st.city, 'submission'::text, s.mpn, true,
              similarity(s.name, $2),
              s.text_embedding, s.embedding_model, s.image_embedding, s.image_embedding_model
         from product_submissions s join stores st on st.id = s.store_id
        where s.status = 'pending' and s.id <> $3 and s.mpn_key = $1
          and ($4::text[] is null or sb_city_key(st.city) = any($4::text[]))
        limit 8`,
      [sub.mpn_key, sub.name, submissionId, cities],
    );
  }
  let byImage: { rows: ScoredRow[] } = { rows: [] };
  let pendingByImage: { rows: ScoredRow[] } = { rows: [] };
  if (image && imageVector) {
    byImage = await db.query<ScoredRow>(
      `select p.id, p.sku, p.name, p.description, null::text as city, 'catalog'::text as kind,
              similarity(p.name, $2) as "nameSim",
              1 - (p.image_embedding <=> $1::vector) as "imageScore",
              p.text_embedding, p.embedding_model, p.image_embedding, p.image_embedding_model
         from products p
        where p.is_active and p.image_embedding_model = $3 and p.image_embedding is not null
        order by p.image_embedding <=> $1::vector
        limit 8`,
      [imageVector, sub.name, image.model],
    );
    pendingByImage = await db.query<ScoredRow>(
      `select s.id, null::text as sku, s.name, s.description, st.city, 'submission'::text as kind,
              similarity(s.name, $3) as "nameSim",
              1 - (s.image_embedding <=> $1::vector) as "imageScore",
              s.text_embedding, s.embedding_model, s.image_embedding, s.image_embedding_model
         from product_submissions s join stores st on st.id = s.store_id
        where s.status = 'pending' and s.id <> $2 and s.image_embedding_model = $4 and s.image_embedding is not null
          and ($5::text[] is null or sb_city_key(st.city) = any($5::text[]))
        order by s.image_embedding <=> $1::vector
        limit 8`,
      [imageVector, submissionId, sub.name, image.model, cities],
    );
  }

  const merged = new Map<string, ScoredRow>();
  for (const row of [...byMpn.rows, ...byVector.rows, ...byTitle.rows, ...pendingByVector.rows, ...pendingByTitle.rows, ...byImage.rows, ...pendingByImage.rows]) {
    const key = `${row.kind}:${row.id}`;
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, row);
      continue;
    }
    merged.set(key, {
      ...prev,
      mpn: prev.mpn ?? row.mpn,
      mpnMatch: Boolean(prev.mpnMatch || row.mpnMatch),
      nameSim: Math.max(Number(prev.nameSim ?? 0), Number(row.nameSim ?? 0)),
      // The same product can surface from the text index and the image index; keep the stronger signal.
      textScore: prev.textScore != null && row.textScore != null ? Math.max(Number(prev.textScore), Number(row.textScore)) : (prev.textScore ?? row.textScore),
      imageScore: prev.imageScore != null && row.imageScore != null ? Math.max(Number(prev.imageScore), Number(row.imageScore)) : (prev.imageScore ?? row.imageScore),
      text_embedding: prev.text_embedding ?? row.text_embedding,
      embedding_model: prev.embedding_model ?? row.embedding_model,
    });
  }
  // Seeded products have no vector yet. Embed the closest titles so the next review hits the HNSW index.
  const candidates = [...merged.values()];
  let embedded = 0;
  for (const row of candidates) {
    if (embedded >= 8) break;
    if (row.embedding_model === text.model && fromPgVector(row.text_embedding)) continue;
    const vector = await embedText(`${row.name}\n${row.description ?? ''}`);
    if (vector.model !== text.model) continue;
    row.text_embedding = vector.vector;
    row.embedding_model = vector.model;
    embedded += 1;
    if (row.kind === 'catalog') {
      await db.query(
        `update products set text_embedding = $2::vector, embedding_model = $3
          where id = $1 and (text_embedding is null or embedding_model is distinct from $3)`,
        [row.id, toPgVector(vector.vector), vector.model],
      );
    }
  }

  return candidates
    .map((row) => scoreRow(row, text, image))
    .filter((row): row is SimilarMatch => row !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);
}

const adminSubmissionQuery = () =>
  orm
    .select({ ...submissionFields, storeName: stores.name, city: stores.city, ownerEmail: users.email })
    .from(ps)
    .innerJoin(stores, eq(stores.id, ps.storeId))
    .innerJoin(users, eq(users.id, stores.ownerId))
    .$dynamic();

export async function getAdminSubmission(id: string, cities: CityScope = null) {
  const [row] = await adminSubmissionQuery().where(and(eq(ps.id, id), inCities(cities)));
  if (!row) throw notFound('Submission not found');
  return { ...present(row), storeName: row.storeName, city: row.city, ownerEmail: row.ownerEmail };
}

export async function listAdminSubmissions(
  status: string | null,
  limit: number,
  offset: number,
  cities: CityScope = null,
  categoryId: string | null = null,
) {
  const rows = await adminSubmissionQuery()
    .where(
      and(
        status ? eq(ps.status, status) : undefined,
        inCities(cities),
        categoryId ? eq(ps.categoryId, categoryId) : undefined,
      ),
    )
    .orderBy(desc(ps.createdAt))
    .limit(limit)
    .offset(offset);
  return rows.map((row) => ({ ...present(row), storeName: row.storeName, city: row.city, ownerEmail: row.ownerEmail }));
}

function newSku() {
  return `SB${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

export async function approveSubmission(
  id: string,
  mergeIntoProductId: string | null,
  cities: CityScope = null,
  categoryId: string | null = null,
  /** When attaching to an existing product, replace its photo with this proposal's. */
  usePhoto = false,
) {
  const approved = await withTransaction(async (c) => {
    const { rows } = await c.query(
      `select s.id, s.status, s.store_id, s.name, s.description, s.category_id, s.brand, s.mrp, s.price, s.stock,
              s.image_key, s.text_embedding, s.embedding_model, s.image_embedding, s.image_embedding_model,
              s.mpn, s.mpn_key, st.status as store_status, st.city
         from product_submissions s join stores st on st.id = s.store_id
        where s.id = $1 and ${cityFilter(2)} for update of s`,
      [id, cities],
    );
    const sub = rows[0];
    if (!sub) throw notFound('Submission not found');
    if (sub.status !== 'pending') throw conflict(`A ${sub.status} submission cannot be approved`);
    if (sub.store_status !== 'approved') throw conflict('Approve the store before its products');
    // The admin may correct the vendor's pick instead of bouncing the whole listing back.
    if (categoryId) sub.category_id = categoryId;
    if (!mergeIntoProductId) await requireCategory(c, sub.category_id);

    let productId = mergeIntoProductId;
    let toppedUp = false;
    if (productId) {
      const product = {
        rows: await ormFor(c)
          .select({ mrp: products.mrp, category_id: products.categoryId, mpn_key: sql<string | null>`${products}.mpn_key` })
          .from(products)
          .where(and(eq(products.id, productId), eq(products.isActive, true))),
      };
      if (!product.rows[0]) throw notFound('Product not found');
      // The customer sees the catalog product's MRP, so the attached offer must sit under it, the
      // same rule a vendor meets when pricing from inventory.
      if (Number(sub.price) > Number(product.rows[0].mrp)) {
        throw unprocessable(
          'price_above_mrp',
          `The vendor's price ₹${sub.price} is above this product's MRP of ₹${product.rows[0].mrp}. Reject with that reason so they can reprice.`,
        );
      }
      if (product.rows[0].category_id !== sub.category_id) {
        throw unprocessable('category_mismatch', 'The proposal is in a different category from this product. Approve it as new or reject it.');
      }
      if (sub.mpn_key && product.rows[0].mpn_key && sub.mpn_key !== product.rows[0].mpn_key) {
        throw unprocessable('mpn_mismatch', `The proposal's part number ${sub.mpn} differs from this product's. Approve it as new or reject it.`);
      }
      // A shop proposing something it already sells is restocking: add the units and take the new price.
      // An admin hold stays; a price hold lifts because the price was just checked against the MRP.
      const topUp = await c.query(
        `update inventory set stock = stock + $3, price = $4,
                is_listed = case when hold_kind = 'admin' then false else true end,
                hold_kind = nullif(hold_kind, 'above_mrp'),
                hold_reason = case when hold_kind = 'above_mrp' then null else hold_reason end,
                held_at = case when hold_kind = 'above_mrp' then null else held_at end
          where store_id = $1 and product_id = $2`,
        [sub.store_id, productId, sub.stock, sub.price],
      );
      toppedUp = (topUp.rowCount ?? 0) > 0;
      if (usePhoto) {
        await c.query(
          `update products set image_key = $2, image_url = null, image_embedding = $3::vector, image_embedding_model = $4
            where id = $1`,
          [productId, sub.image_key, sub.image_embedding, sub.image_embedding_model],
        );
      }
      // The part number lives on the company-wide product, so only an all-regions admin (cities === null)
      // may set it; a regional merge still attaches the stock and leaves the number for a global review.
      if (sub.mpn && !product.rows[0].mpn_key && cities === null) {
        await c.query('savepoint mpn');
        try {
          await ormFor(c).update(products).set({ mpn: sub.mpn }).where(eq(products.id, productId));
          await c.query('release savepoint mpn');
        } catch (err) {
          // Another product of the same brand already carries it; the attach still goes through.
          await c.query('rollback to savepoint mpn');
          await c.query('release savepoint mpn');
          if ((err as { code?: string }).code !== '23505') throw err;
        }
      }
    } else {
      if (sub.mpn_key) {
        const taken = await c.query<{ name: string; sku: string }>(
          `select name, sku from products where mpn_key = $1 and lower(coalesce(brand, '')) = lower(coalesce($2::text, '')) limit 1`,
          [sub.mpn_key, sub.brand],
        );
        if (taken.rows[0]) {
          throw conflict(
            `${taken.rows[0].name} (${taken.rows[0].sku}) already has part number ${sub.mpn}. Attach the stock to it instead.`,
            { code: 'mpn_taken' },
          );
        }
      }
      let inserted = null;
      for (let attempt = 0; attempt < 3 && !inserted; attempt++) {
        // A unique-key failure aborts the transaction in Postgres, so each try gets its own savepoint.
        await c.query('savepoint sku');
        try {
          inserted = await c.query<{ id: string }>(
            `insert into products
               (sku, name, category_id, brand, description, image_key, mrp, is_active,
                text_embedding, embedding_model, image_embedding, image_embedding_model, mpn)
             values ($1, $2, $3, $4, $5, $6, $7, true, $8::vector, $9, $10::vector, $11, $12)
             returning id`,
            [newSku(), sub.name, sub.category_id, sub.brand, sub.description, sub.image_key, sub.mrp,
              sub.text_embedding, sub.embedding_model, sub.image_embedding, sub.image_embedding_model, sub.mpn],
          );
          await c.query('release savepoint sku');
        } catch (err) {
          await c.query('rollback to savepoint sku');
          await c.query('release savepoint sku');
          const e = err as { code?: string; constraint?: string };
          if (e.code !== '23505') throw err;
          if (e.constraint === 'products_mpn_brand_key') {
            throw conflict(`Another product already has part number ${sub.mpn}. Attach the stock to it instead.`, { code: 'mpn_taken' });
          }
        }
      }
      if (!inserted?.rows[0]) throw conflict('Could not allocate a SKU. Try again.');
      productId = inserted.rows[0].id;
    }

    if (!toppedUp) {
      await ormFor(c)
        .insert(inventory)
        .values({ storeId: sub.store_id, productId: productId!, price: Number(sub.price), stock: sub.stock, isListed: true });
    }
    await ormFor(c)
      .update(ps)
      .set({ status: 'approved', productId, categoryId: sub.category_id, reviewNote: null })
      .where(eq(ps.id, id));
    return {
      id,
      status: 'approved' as const,
      productId,
      toppedUp,
      categoryId: sub.category_id as string,
      city: sub.city as string,
      name: sub.name as string,
    };
  });
  void bumpCatalog();
  return approved;
}

export async function rejectSubmission(id: string, reason: string, cities: CityScope = null) {
  const { rows } = await pool.query(
    `update product_submissions s set status = 'rejected', review_note = $2
       from stores st
      where s.id = $1 and s.status = 'pending' and st.id = s.store_id and ${cityFilter(3)}
      returning s.id, s.status, st.city, s.name`,
    [id, reason, cities],
  );
  if (!rows[0]) throw notFound('Submission not found');
  return rows[0];
}

export function pipeImage(res: Response, file: { key: string; stream: NodeJS.ReadableStream }, cache: 'public' | 'private') {
  res.setHeader('Content-Type', imageContentType(file.key));
  res.setHeader('Cache-Control', cache === 'public' ? 'public, max-age=86400' : 'private, no-store');
  file.stream.on('error', (err) => {
    logger.error({ err, key: file.key }, 'image stream failed');
    if (!res.headersSent) res.status(404).end();
    else res.destroy(err as Error);
  });
  file.stream.pipe(res);
}
