import { describe, expect, it } from 'vitest';
import {
  categoryProbability,
  coPurchaseLift,
  logPriceFit,
  priceBand,
  rank,
  type Candidate,
  type ScoreInput,
} from '../src/recommend/model.js';

const empty = { n: 0, sumLog: 0, sumLogSq: 0 };
const stats = (prices: number[]) => ({
  n: prices.length,
  sumLog: prices.reduce((a, p) => a + Math.log(p), 0),
  sumLogSq: prices.reduce((a, p) => a + Math.log(p) ** 2, 0),
});

describe('category taste (Dirichlet)', () => {
  const global = { sensors: 50, boards: 50 };

  it('falls back to the population share for a new customer', () => {
    const p = categoryProbability('sensors', { customer: {}, global, categoryCount: 2 });
    expect(p).toBeCloseTo(0.5, 2);
  });

  it('moves toward the customer as purchases accumulate', () => {
    const few = categoryProbability('sensors', { customer: { sensors: 2 }, global, categoryCount: 2 });
    const many = categoryProbability('sensors', { customer: { sensors: 40 }, global, categoryCount: 2 });
    expect(few).toBeGreaterThan(0.5);
    expect(many).toBeGreaterThan(few);
    expect(many).toBeLessThan(1);
  });

  it('never rules out a category nobody has bought yet', () => {
    expect(categoryProbability('tools', { customer: { sensors: 9 }, global, categoryCount: 3 })).toBeGreaterThan(0);
  });
});

describe('price band (log-normal)', () => {
  it('centres on the customer once they have a history', () => {
    const band = priceBand(stats([200, 250, 220, 180, 210, 230]), stats([2000, 3000, 2500]));
    expect(Math.exp(band.mu)).toBeGreaterThan(200);
    expect(Math.exp(band.mu)).toBeLessThan(800);
  });

  it('prefers prices inside the band', () => {
    const band = priceBand(stats([200, 220, 240, 210]), empty);
    expect(logPriceFit(220, band)).toBeGreaterThan(logPriceFit(5000, band));
    expect(logPriceFit(0, band)).toBe(-Infinity);
  });
});

describe('bought together (Beta-smoothed lift)', () => {
  it('is about 1 with no evidence and grows with shared orders', () => {
    expect(coPurchaseLift({ together: 0, anchorOrders: 0 }, 0.05)).toBeCloseTo(1, 5);
    expect(coPurchaseLift({ together: 8, anchorOrders: 10 }, 0.05)).toBeGreaterThan(5);
  });

  it('treats one shared order as weak evidence', () => {
    const one = coPurchaseLift({ together: 1, anchorOrders: 1 }, 0.05);
    const many = coPurchaseLift({ together: 30, anchorOrders: 30 }, 0.05);
    expect(one).toBeLessThan(many);
  });
});

describe('ranking', () => {
  const input: ScoreInput = {
    categories: { customer: { sensors: 6 }, global: { sensors: 10, boards: 10, tools: 10 }, categoryCount: 3 },
    band: priceBand(stats([300, 350, 280, 320]), empty),
    totalOrders: 100,
  };
  const item = (id: string, categoryId: string, price: number, extra: Partial<Candidate> = {}): Candidate => ({
    productId: id, categoryId, price, orders: 5, withAnchors: [], ...extra,
  });

  it('puts the customer’s category and price range first', () => {
    const out = rank([item('drill', 'tools', 9000), item('lidar', 'sensors', 320), item('uno', 'boards', 900)], input, 3);
    expect(out[0]?.productId).toBe('lidar');
    expect(out[out.length - 1]?.productId).toBe('drill');
  });

  it('lifts what is bought with the cart and says why', () => {
    const cable = item('cable', 'tools', 320, { withAnchors: [{ together: 20, anchorOrders: 25 }] });
    const out = rank([item('lidar', 'sensors', 320), cable], input, 2);
    expect(out[0]).toMatchObject({ productId: 'cable', reason: 'bought_together' });
  });

  it('caps one category so the shelf stays varied', () => {
    const many = Array.from({ length: 6 }, (_, i) => item(`s${i}`, 'sensors', 300));
    const out = rank([...many, item('uno', 'boards', 300)], input, 10, 3);
    expect(out.filter((s) => s.productId.startsWith('s'))).toHaveLength(3);
    expect(out.map((s) => s.productId)).toContain('uno');
  });
});
