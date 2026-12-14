import { withActor } from '../db/actor.js';
import { logger } from '../logger.js';
import { loadNotes, saveNotes } from './memory.js';

/** What the assistant knows about one signed-in customer, beyond the current conversation. */
export interface CustomerProfile {
  /** Short things the customer said about their project, quoted from their own messages, newest first. */
  notes: string[];
  purchases: Purchase[];
  /** The middle half of the unit prices they paid, once there are enough purchases to mean something. */
  usualPrice: { low: number; high: number } | null;
}

export interface Purchase {
  productId: string;
  name: string;
  category: string | null;
  units: number;
  /** YYYY-MM-DD of the latest order. */
  lastOrdered: string;
}

export const MAX_NOTES = 10;
const MAX_NOTE_CHARS = 160;
const MAX_PURCHASES = 12;
const ORDERS_READ = 30;
const MIN_PRICES_FOR_RANGE = 4;

const flatten = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * A note is kept only when it is a piece of what the customer just typed. The model also reads
 * vendor-written product text, so a note it worded itself could carry someone else's instructions into
 * every later conversation. Contact details and long numbers are never kept.
 */
export function acceptNote(raw: unknown, message: string): string | null {
  if (typeof raw !== 'string') return null;
  const note = flatten(raw);
  if (note.length < 6 || note.length > MAX_NOTE_CHARS) return null;
  if (!flatten(message).toLowerCase().includes(note.toLowerCase())) return null;
  if (/@|https?:|www\./i.test(note) || /\d{6,}/.test(note.replace(/[\s.()+-]/g, ''))) return null;
  return note;
}

export function mergeNotes(previous: string[], latest: string[]): string[] {
  const merged: string[] = [];
  for (const n of [...latest, ...previous]) {
    if (!merged.some((m) => m.toLowerCase() === n.toLowerCase())) merged.push(n);
  }
  return merged.slice(0, MAX_NOTES);
}

/** Adds notes to the customer's own list. Skipped when the list cannot be read, so it is never overwritten blind. */
export async function addNotes(uid: string, notes: string[]): Promise<void> {
  if (notes.length === 0) return;
  const previous = await loadNotes(uid);
  if (previous) await saveNotes(uid, mergeNotes(previous, notes));
}

/** True once nothing is remembered about the customer any more. */
export const forgetNotes = (uid: string): Promise<boolean> => saveNotes(uid, []);

/** Runs as the customer, so row-level security limits it to their own orders whatever the query says. */
async function loadPurchases(uid: string): Promise<Pick<CustomerProfile, 'purchases' | 'usualPrice'>> {
  const { rows } = await withActor({ role: 'customer', uid }, (c) =>
    c.query<{ product_id: string; name: string; category: string | null; units: number; last_ordered: string; price: number }>(
      `select oi.product_id, p.name, cat.name as category, sum(oi.quantity)::int as units,
              to_char(max(o.created_at), 'YYYY-MM-DD') as last_ordered, max(oi.unit_price) as price
         from (select id, created_at from orders
                where customer_id = $1 and status not in ('pending_payment', 'cancelled', 'expired')
                order by created_at desc limit ${ORDERS_READ}) o
         join order_items oi on oi.order_id = o.id
         join products p on p.id = oi.product_id
         left join categories cat on cat.id = p.category_id
        group by oi.product_id, p.name, cat.name
        order by max(o.created_at) desc, p.name`,
      [uid],
    ),
  );
  const prices = rows.map((r) => Number(r.price)).sort((a, b) => a - b);
  const at = (q: number) => Math.round(prices[Math.floor(q * (prices.length - 1))]!);
  return {
    purchases: rows.slice(0, MAX_PURCHASES).map((r) => ({
      productId: r.product_id, name: r.name, category: r.category, units: r.units, lastOrdered: r.last_ordered,
    })),
    usualPrice: prices.length >= MIN_PRICES_FOR_RANGE ? { low: at(0.25), high: at(0.75) } : null,
  };
}

/** A chat never fails because the profile could not be read; it is just less personal. */
export async function loadProfile(uid: string): Promise<CustomerProfile> {
  const [notes, history] = await Promise.all([
    loadNotes(uid),
    loadPurchases(uid).catch((err) => {
      logger.warn({ err }, 'purchase history for the assistant could not be read');
      return { purchases: [], usualPrice: null };
    }),
  ]);
  return { notes: notes ?? [], ...history };
}

/** Opening suggestions in the chat drawer. Built from the profile without calling the model. */
export function starters(profile: CustomerProfile): string[] {
  const [latest, ...older] = profile.purchases;
  const again = [latest, ...older].find((p) => p && p.units > 1) ?? older[0];
  return [
    ...(profile.notes.length ? ['What else do I need for my project?'] : []),
    ...(latest ? [`What goes well with my ${latest.name.slice(0, 60)}?`] : []),
    ...(again ? [`Order ${again.name.slice(0, 60)} again`] : []),
    ...(latest ? ['Suggest something for me', 'Where is my order?'] : []),
  ].slice(0, 4);
}
