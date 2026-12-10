import type pg from 'pg';
import { categoryAnchorText, scoreCategories } from '../catalog/categories.js';
import { currentTextModel, embedText, toPgVector } from '../catalog/embeddings.js';
import { and, asc, desc, eq, inArray, isNull, like, ne, or, sql } from 'drizzle-orm';
import { ormFor, type Orm } from '../db/orm.js';
import { pool, withTransaction, type Db } from '../db/pool.js';
import { categories, products, storefrontVersions } from '../db/schema.js';
import { conflict, notFound, unprocessable } from '../errors.js';
import { DEFAULT_SETTINGS, storefrontSettings, type StorefrontSettings } from './settings.js';

export const MIN_VISIBLE_CATEGORIES = 5;
export const MAX_CATEGORIES = 12;

export interface Category {
  id: string;
  name: string;
  description: string;
  keywords: string[];
  icon: string;
  isVisible: boolean;
  sortOrder: number;
  productCount: number;
}

const categoryFields = {
  id: categories.id,
  name: categories.name,
  description: categories.description,
  keywords: categories.keywords,
  icon: categories.icon,
  isVisible: categories.isVisible,
  sortOrder: categories.sortOrder,
  // Written out in full: in a one-table select Drizzle drops the table name from column references,
  // and an unqualified "id" inside this subquery would mean products.id.
  productCount: sql<number>`(select count(*)::int from products p
    where p.category_id = "categories"."id" and p.is_active)`,
};

export async function listCategories(db: Db = pool, opts: { visibleOnly?: boolean } = {}): Promise<Category[]> {
  return ormFor(db)
    .select(categoryFields)
    .from(categories)
    .where(opts.visibleOnly ? eq(categories.isVisible, true) : undefined)
    .orderBy(asc(categories.sortOrder), asc(categories.name));
}

const sameName = (name: string) => sql`lower(${categories.name}) = lower(${name})`;

async function categoryIdsIn(orm: Orm, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await orm.select({ id: categories.id }).from(categories).where(inArray(categories.id, ids));
  return rows.map((r) => r.id);
}

/**
 * Runs a category change under a table lock and re-checks the shelf rules before committing, so
 * two admins editing at once cannot push it past 12 or below 5 visible.
 */
async function withShelfRules<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return withTransaction(async (c) => {
    await c.query('lock table categories in share row exclusive mode');
    const result = await fn(c);
    const [counts] = await ormFor(c)
      .select({
        total: sql<number>`count(*)::int`,
        visible: sql<number>`(count(*) filter (where ${categories.isVisible}))::int`,
      })
      .from(categories);
    const { total, visible } = counts!;
    if (total > MAX_CATEGORIES) {
      throw unprocessable('too_many_categories', `The storefront can have at most ${MAX_CATEGORIES} categories. Remove one first.`);
    }
    if (visible < MIN_VISIBLE_CATEGORIES) {
      throw unprocessable('too_few_categories', `Customers need at least ${MIN_VISIBLE_CATEGORIES} visible categories.`);
    }
    return result;
  });
}

const slugify = (name: string) =>
  name.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'category';

export interface CategoryInput {
  name: string;
  description: string;
  keywords: string[];
  icon: string;
  isVisible: boolean;
}

export async function createCategory(input: CategoryInput): Promise<Category> {
  return withShelfRules(async (c) => {
    const orm = ormFor(c);
    const dup = await orm.select({ id: categories.id }).from(categories).where(sameName(input.name));
    if (dup[0]) throw conflict(`A category called "${input.name}" already exists`);
    const base = slugify(input.name);
    const taken = new Set(
      (await orm.select({ id: categories.id }).from(categories).where(like(categories.id, `${base}%`))).map((r) => r.id),
    );
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    await orm.insert(categories).values({
      id,
      ...input,
      sortOrder: sql`(select coalesce(max(${categories.sortOrder}), 0) + 1 from ${categories})`,
    });
    return (await listCategories(c)).find((x) => x.id === id)!;
  });
}

export async function updateCategory(id: string, patch: Partial<CategoryInput>): Promise<Category> {
  return withShelfRules(async (c) => {
    const orm = ormFor(c);
    if (patch.name) {
      const dup = await orm.select({ id: categories.id }).from(categories).where(and(sameName(patch.name), ne(categories.id, id)));
      if (dup[0]) throw conflict(`A category called "${patch.name}" already exists`);
    }
    const changed = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    // New wording means the stored vector no longer describes the category.
    const reworded = patch.name !== undefined || patch.description !== undefined || patch.keywords !== undefined;
    const updated = await orm
      .update(categories)
      .set({ ...changed, updatedAt: sql`now()`, ...(reworded && { textEmbedding: null }) })
      .where(eq(categories.id, id))
      .returning({ id: categories.id });
    if (!updated[0]) throw notFound('Category not found');
    return (await listCategories(c)).find((x) => x.id === id)!;
  });
}

export async function reorderCategories(ids: string[]): Promise<Category[]> {
  return withShelfRules(async (c) => {
    const current = (await ormFor(c).select({ id: categories.id }).from(categories)).map((r) => r.id);
    if (ids.length !== current.length || new Set(ids).size !== ids.length || !current.every((id) => ids.includes(id))) {
      throw unprocessable('order_mismatch', 'The new order must list every category exactly once. Refresh and try again.');
    }
    // One statement for the whole order; Drizzle has no builder for update ... from unnest().
    await ormFor(c).execute(sql`update ${categories} set sort_order = o.pos, updated_at = now()
      from unnest(${sql.param(ids)}::text[]) with ordinality as o(id, pos) where ${categories.id} = o.id`);
    return listCategories(c);
  });
}

/** Removing a category moves its products and pending proposals to another one first. */
export async function deleteCategory(id: string, moveTo: string): Promise<{ moved: number }> {
  if (id === moveTo) throw unprocessable('same_category', 'Pick a different category to move the products to');
  return withShelfRules(async (c) => {
    const orm = ormFor(c);
    const both = await categoryIdsIn(orm, [id, moveTo]);
    if (!both.includes(id)) throw notFound('Category not found');
    if (!both.includes(moveTo)) throw unprocessable('unknown_category', 'The category to move products to does not exist');
    const moved = await orm
      .update(products)
      .set({ categoryId: moveTo, updatedAt: sql`now()` })
      .where(eq(products.categoryId, id))
      .returning({ id: products.id });
    await orm.execute(sql`update product_submissions set category_id = ${moveTo} where category_id = ${id}`);
    await orm.delete(categories).where(eq(categories.id, id));
    return { moved: moved.length };
  });
}

/** Embeds any category whose wording changed, or that was embedded with a different model. */
export async function ensureCategoryEmbeddings(db: Db = pool): Promise<number> {
  const orm = ormFor(db);
  const rows = await orm
    .select({ id: categories.id, name: categories.name, description: categories.description, keywords: categories.keywords })
    .from(categories)
    .where(or(isNull(categories.textEmbedding), sql`${categories.embeddingModel} is distinct from ${currentTextModel()}`));
  for (const c of rows) {
    const e = await embedText(categoryAnchorText(c));
    await orm
      .update(categories)
      .set({ textEmbedding: sql`${toPgVector(e.vector)}::vector`, embeddingModel: e.model })
      .where(eq(categories.id, c.id));
  }
  return rows.length;
}

export interface CategorySuggestion {
  productId: string;
  sku: string;
  name: string;
  currentCategoryId: string;
  suggestedCategoryId: string;
  /** How far ahead the suggestion is of the current category; 1 is about one extra keyword match. */
  margin: number;
  keywordHits: number;
  similarity: number | null;
  recommended: boolean;
}

const RECOMMEND_MARGIN = 1;

export async function categorySuggestions(db: Db = pool): Promise<{ scanned: number; suggestions: CategorySuggestion[] }> {
  await ensureCategoryEmbeddings(db);
  const anchors = await ormFor(db).select({ id: categories.id, keywords: categories.keywords }).from(categories);
  // pgvector scores every product against every category in one pass (at most 12 per product).
  const { rows } = await db.query<{
    id: string; sku: string; name: string; description: string | null; categoryId: string; sims: Record<string, number>;
  }>(
    `select p.id, p.sku, p.name, p.description, p.category_id as "categoryId",
            coalesce((select jsonb_object_agg(c.id, round((1 - (p.text_embedding <=> c.text_embedding))::numeric, 4))
                        from categories c
                       where c.text_embedding is not null and c.embedding_model = p.embedding_model), '{}'::jsonb) as sims
       from products p
      where p.is_active
      order by p.name
      limit 5000`,
  );
  const suggestions: CategorySuggestion[] = [];
  for (const p of rows) {
    const sims = Object.fromEntries(Object.entries(p.sims).map(([k, v]) => [k, Number(v)]));
    const scored = scoreCategories(p, anchors, sims);
    const best = scored[0];
    if (!best || best.categoryId === p.categoryId) continue;
    const current = scored.find((s) => s.categoryId === p.categoryId);
    const margin = Math.round((best.score - (current?.score ?? 0)) * 100) / 100;
    suggestions.push({
      productId: p.id,
      sku: p.sku,
      name: p.name,
      currentCategoryId: p.categoryId,
      suggestedCategoryId: best.categoryId,
      margin,
      keywordHits: best.keywordHits,
      similarity: best.similarity,
      recommended: margin >= RECOMMEND_MARGIN,
    });
  }
  suggestions.sort((a, b) => b.margin - a.margin);
  return { scanned: rows.length, suggestions };
}

export async function moveProducts(moves: { productId: string; categoryId: string }[]): Promise<number> {
  return withTransaction(async (c) => {
    const ids = [...new Set(moves.map((m) => m.categoryId))];
    const known = await categoryIdsIn(ormFor(c), ids);
    if (known.length !== ids.length) throw unprocessable('unknown_category', 'One of the target categories no longer exists. Refresh the suggestions.');
    const { rowCount } = await c.query(
      `update products set category_id = m.category_id, updated_at = now()
         from unnest($1::uuid[], $2::text[]) as m(id, category_id)
        where products.id = m.id`,
      [moves.map((m) => m.productId), moves.map((m) => m.categoryId)],
    );
    return rowCount ?? 0;
  });
}

// ---------------------------------------------------------------------------------------------
// Published storefront settings

export interface StorefrontVersion {
  id: number;
  note: string | null;
  publishedBy: string;
  restoredFrom: number | null;
  createdAt: string;
}

const versionFields = {
  id: storefrontVersions.id,
  note: storefrontVersions.note,
  publishedBy: storefrontVersions.publishedBy,
  restoredFrom: storefrontVersions.restoredFrom,
  createdAt: sql<string>`${storefrontVersions.createdAt}`,
};

/** The live settings. Anything that no longer fits the schema falls back to the defaults. */
export async function liveSettings(db: Db = pool): Promise<{ settings: StorefrontSettings; version: StorefrontVersion | null }> {
  const [row] = await ormFor(db)
    .select({ ...versionFields, settings: storefrontVersions.settings })
    .from(storefrontVersions)
    .orderBy(desc(storefrontVersions.id))
    .limit(1);
  if (!row) return { settings: DEFAULT_SETTINGS, version: null };
  const parsed = storefrontSettings.safeParse(row.settings);
  const { settings: _raw, ...version } = row;
  return { settings: parsed.success ? parsed.data : DEFAULT_SETTINGS, version };
}

export async function listVersions(db: Db = pool, limit = 20): Promise<StorefrontVersion[]> {
  return ormFor(db).select(versionFields).from(storefrontVersions).orderBy(desc(storefrontVersions.id)).limit(limit);
}

/** Banner buttons and home rows may only point at categories that exist. */
async function assertCategoriesExist(db: Db, settings: StorefrontSettings) {
  const referenced = new Set<string>();
  for (const s of settings.hero.slides) if (s.cta.kind === 'category') referenced.add(s.cta.categoryId);
  if (settings.announcement.cta?.kind === 'category') referenced.add(settings.announcement.cta.categoryId);
  for (const s of settings.home.sections) if (s.type === 'category' && s.categoryId) referenced.add(s.categoryId);
  if (referenced.size === 0) return;
  const found = await categoryIdsIn(ormFor(db), [...referenced]);
  const missing = [...referenced].filter((id) => !found.includes(id));
  if (missing.length) throw unprocessable('unknown_category', `These categories no longer exist: ${missing.join(', ')}`);
}

export async function publishSettings(
  settings: StorefrontSettings,
  note: string | null,
  publishedBy: string,
  restoredFrom: number | null = null,
): Promise<StorefrontVersion> {
  await assertCategoriesExist(pool, settings);
  const [version] = await ormFor(pool)
    .insert(storefrontVersions)
    .values({ settings, note, publishedBy, restoredFrom })
    .returning(versionFields);
  return version!;
}

export async function versionSettings(id: number): Promise<StorefrontSettings> {
  const [row] = await ormFor(pool)
    .select({ settings: storefrontVersions.settings })
    .from(storefrontVersions)
    .where(eq(storefrontVersions.id, id));
  if (!row) throw notFound('Version not found');
  const parsed = storefrontSettings.safeParse(row.settings);
  if (!parsed.success) throw unprocessable('outdated_version', 'This version was saved in an older format and cannot be restored');
  return parsed.data;
}
