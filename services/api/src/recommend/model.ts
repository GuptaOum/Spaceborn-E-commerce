// Bayesian product scoring for "recommended for you". Pure functions: the service feeds them counts that
// the Kafka consumer keeps up to date, so the model is easy to test and costs no extra infrastructure.
//
// For a candidate product p and customer u the score is a naive-Bayes log posterior:
//
//   log P(p | u) ∝ log P(category(p) | u)      category taste, Dirichlet-multinomial
//                + log P(price(p) | u)         usual price band, log-normal with a Normal prior
//                + log lift(p | cart, history) "bought together", Beta-smoothed co-purchase rate
//                + log P(p)                    popularity prior, so new customers still get sensible picks
//
// Every term starts at the population prior and moves toward the customer's own data as it grows, so one
// purchase nudges the ranking and twenty purchases dominate it. Nothing is trained offline.

/** Pseudo-counts of the category prior: how many purchases it takes before a customer's own taste dominates. */
export const CATEGORY_PRIOR_STRENGTH = 5;
/** Pseudo-observations of the price prior, in purchases. */
export const PRICE_PRIOR_STRENGTH = 3;
/** Pseudo-orders behind each co-purchase rate. */
export const COPURCHASE_PRIOR_STRENGTH = 10;
/** Spread of the population price band in log-rupees when a customer has no history (about ×3 either way). */
export const PRIOR_LOG_SD = 1.1;
/** A floor on a customer's own spread, so two identical purchases do not rule out everything else. */
const MIN_LOG_SD = 0.35;

export interface CategoryCounts {
  /** Purchases per category, for this customer. */
  customer: Record<string, number>;
  /** Purchases per category, across all customers (the prior). */
  global: Record<string, number>;
  /** Number of categories in the catalog, so an unseen category still gets a share of the prior. */
  categoryCount: number;
}

/**
 * Posterior mean of the customer's category distribution under a Dirichlet prior centred on the
 * population: (n_uc + α·π_c) / (N_u + α), with π_c Laplace-smoothed so no category is impossible.
 */
export function categoryProbability(category: string, c: CategoryCounts): number {
  const globalTotal = sum(Object.values(c.global));
  const k = Math.max(1, c.categoryCount);
  const prior = ((c.global[category] ?? 0) + 1) / (globalTotal + k);
  const own = c.customer[category] ?? 0;
  const ownTotal = sum(Object.values(c.customer));
  return (own + CATEGORY_PRIOR_STRENGTH * prior) / (ownTotal + CATEGORY_PRIOR_STRENGTH);
}

/** Running sums of log(unit price), enough to recover a mean and variance. */
export interface PriceStats {
  n: number;
  sumLog: number;
  sumLogSq: number;
}

export interface PriceBand {
  /** Posterior mean of log(price). */
  mu: number;
  /** Predictive standard deviation of log(price). */
  sd: number;
}

/**
 * The customer's usual price band. The mean is a precision-weighted blend of the population mean and the
 * customer's own (a conjugate Normal update with PRICE_PRIOR_STRENGTH pseudo-purchases); the spread
 * shrinks from the population spread toward the customer's as purchases accumulate.
 */
export function priceBand(own: PriceStats, population: PriceStats): PriceBand {
  const popMu = population.n > 0 ? population.sumLog / population.n : Math.log(500);
  const k = PRICE_PRIOR_STRENGTH;
  const mu = (k * popMu + own.sumLog) / (k + own.n);
  const ownVar = own.n > 1 ? Math.max(0, own.sumLogSq / own.n - (own.sumLog / own.n) ** 2) : PRIOR_LOG_SD ** 2;
  const variance = (k * PRIOR_LOG_SD ** 2 + own.n * ownVar) / (k + own.n);
  return { mu, sd: Math.max(MIN_LOG_SD, Math.sqrt(variance)) };
}

/** Log density of a price under the band, up to a constant (log-normal, so ₹100 vs ₹200 is as far as ₹1000 vs ₹2000). */
export function logPriceFit(price: number, band: PriceBand): number {
  if (!(price > 0)) return -Infinity;
  const z = (Math.log(price) - band.mu) / band.sd;
  return -0.5 * z * z - Math.log(band.sd);
}

export interface CoPurchase {
  /** Orders containing both the anchor and the candidate. */
  together: number;
  /** Orders containing the anchor. */
  anchorOrders: number;
}

/**
 * How much more likely the candidate is given an anchor already in the cart or bought before:
 * P(b | a) / P(b), with P(b | a) Beta-smoothed toward P(b) so a single shared order is weak evidence.
 */
export function coPurchaseLift(c: CoPurchase, candidateRate: number): number {
  const base = clamp(candidateRate, 1e-6, 1);
  const k = COPURCHASE_PRIOR_STRENGTH;
  const conditional = (c.together + k * base) / (c.anchorOrders + k);
  return conditional / base;
}

export interface Candidate {
  productId: string;
  categoryId: string;
  price: number;
  /** Orders that included this product, across all customers. */
  orders: number;
  /** Co-purchase counts against each anchor (cart items first, then past purchases). */
  withAnchors: CoPurchase[];
}

export interface ScoreInput {
  categories: CategoryCounts;
  band: PriceBand;
  /** Total orders on the platform, for the popularity prior. */
  totalOrders: number;
}

export interface Scored {
  productId: string;
  score: number;
  /** Which term contributed most, for the "why" label on the card. */
  reason: 'bought_together' | 'your_category' | 'your_price_range' | 'popular';
}

/** Scores one candidate. Higher is better; only the order matters. */
export function scoreCandidate(c: Candidate, input: ScoreInput): Scored {
  const total = Math.max(1, input.totalOrders);
  const popularity = (c.orders + 1) / (total + 2);
  const terms = {
    your_category: Math.log(categoryProbability(c.categoryId, input.categories)),
    your_price_range: logPriceFit(c.price, input.band),
    // The strongest anchor counts; summing would reward products that are merely bought often.
    bought_together: c.withAnchors.length ? Math.log(Math.max(...c.withAnchors.map((a) => coPurchaseLift(a, popularity)))) : 0,
    popular: Math.log(popularity),
  };
  const score = terms.your_category + terms.your_price_range + terms.bought_together + terms.popular;
  // The label names the term that lifted this product most above an average candidate.
  const lifts = {
    bought_together: terms.bought_together,
    your_category: terms.your_category - Math.log(1 / Math.max(1, input.categories.categoryCount)),
    your_price_range: terms.your_price_range + 0.5 + Math.log(input.band.sd),
    popular: 0,
  };
  const reason = (Object.entries(lifts) as [Scored['reason'], number][]).reduce((a, b) => (b[1] > a[1] ? b : a))[0];
  return { productId: c.productId, score, reason };
}

/** Ranks candidates and keeps at most `perCategory` from any one category so the shelf is not all cables. */
export function rank(candidates: Candidate[], input: ScoreInput, limit: number, perCategory = 3): Scored[] {
  const scored = candidates.map((c) => ({ c, s: scoreCandidate(c, input) })).sort((a, b) => b.s.score - a.s.score);
  const taken = new Map<string, number>();
  const out: Scored[] = [];
  for (const { c, s } of scored) {
    const n = taken.get(c.categoryId) ?? 0;
    if (n >= perCategory) continue;
    taken.set(c.categoryId, n + 1);
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
