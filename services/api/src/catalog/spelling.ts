import type { Db } from '../db/pool.js';
import { withLocalSetting } from '../db/localSetting.js';

/** Words shorter than this are left alone: too many real words sit one letter apart. */
const MIN_WORD = 4;
/** From this length a word may be two letters off, below it only one. */
const LONG_WORD = 8;
/** Only this many words of one query are looked up. */
const MAX_WORDS = 6;
/** How alike a product name must be for its words to be considered. The edit distance decides. */
const TRIGRAM_FLOOR = 0.3;
const NAMES_PER_WORD = 40;

const wordsOf = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

/** Part numbers are skipped: L293D and L298N are different parts, not a typo of each other. */
export const checkableWords = (query: string) =>
  [...new Set(wordsOf(query).filter((w) => w.length >= MIN_WORD && /^[a-z]+$/.test(w)))].slice(0, MAX_WORDS);

/** Letters to add, drop, change or swap with their neighbour to turn one word into the other. */
export function editDistance(a: string, b: string): number {
  let beforeLast: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const change = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + change);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, beforeLast[j - 2]! + 1);
      row.push(best);
    }
    beforeLast = last;
    last = row;
  }
  return last[b.length]!;
}

/** The word from `names` closest to `word`, or null when none is close enough. Earlier names win ties. */
export function closestWord(word: string, names: string[]): string | null {
  let best: string | null = null;
  let bestDistance = (word.length >= LONG_WORD ? 2 : 1) + 1;
  for (const candidate of names.flatMap(wordsOf)) {
    if (candidate.length < MIN_WORD || !/^[a-z]+$/.test(candidate)) continue;
    const distance = editDistance(word, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * The query with misspelled words replaced by the closest word in a product name ("ardiuno" becomes
 * "arduino"), or null when there is nothing to fix. A word the keyword search can already find, or
 * one it ignores (such as "with"), is never changed.
 */
export async function correctSpelling(db: Db, query: string): Promise<string | null> {
  const words = checkableWords(query);
  if (!words.length) return null;
  const { rows } = await withLocalSetting(db, 'pg_trgm.word_similarity_threshold', String(TRIGRAM_FLOOR), (c) =>
    c.query<{ word: string; names: string[] }>(
      `select w.word,
              array(select p.name from products p
                     where p.is_active and w.word <% p.name
                     order by word_similarity(w.word, p.name) desc, p.name
                     limit ${NAMES_PER_WORD}) as names
         from unnest($1::text[]) as w(word)
        where numnode(plainto_tsquery('english', w.word)) > 0
          and not exists (
            select 1 from products p
             where p.is_active
               and (p.search_tsv @@ plainto_tsquery('english', w.word) or p.name ilike '%' || w.word || '%'
                    or p.sku ilike '%' || w.word || '%' or p.brand ilike '%' || w.word || '%'
                    or p.description ilike '%' || w.word || '%'))`,
      [words],
    ),
  );
  const fixes = new Map<string, string>();
  for (const { word, names } of rows) {
    const fix = closestWord(word, names);
    if (fix) fixes.set(word, fix);
  }
  if (!fixes.size) return null;
  return query.replace(/[a-z0-9]+/gi, (w) => fixes.get(w.toLowerCase()) ?? w);
}
