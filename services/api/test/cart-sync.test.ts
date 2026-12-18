import { describe, expect, it } from 'vitest';
import { cartLines, mergeLines, sameLines } from '../../../packages/web-core/src/cartSync.js';

const line = (productId: string, quantity: number) => ({ productId, quantity });
const byId = (lines: { productId: string; quantity: number }[]) =>
  Object.fromEntries(lines.map((l) => [l.productId, l.quantity]));
const merge = (...args: Parameters<typeof mergeLines>) => byId(mergeLines(...args));

describe('merging a cart between devices', () => {
  it('takes what the other device did to products this one left alone', () => {
    expect(merge([line('a', 1), line('b', 2)], [line('a', 1), line('b', 2)], [line('a', 4), line('c', 1)])).toEqual({ a: 4, c: 1 });
  });

  it('keeps what this device did, removals included', () => {
    expect(merge([line('a', 1), line('b', 2)], [line('a', 3), line('c', 1)], [line('a', 1), line('b', 2)])).toEqual({ a: 3, c: 1 });
  });

  it('lets this device win when both changed the same product', () => {
    expect(merge([line('a', 1)], [line('a', 2)], [line('a', 5)])).toEqual({ a: 2 });
  });

  it('joins a guest cart to the saved one without adding quantities together', () => {
    expect(merge([], [line('a', 2), line('b', 1)], [line('a', 3), line('c', 1)])).toEqual({ a: 3, b: 1, c: 1 });
  });

  it('empties the cart here after it was ordered on another device', () => {
    expect(merge([line('a', 2)], [line('a', 2)], [])).toEqual({});
  });

  it('gives the same answer when a save went through but its reply was lost', () => {
    const base = [line('a', 1)];
    const local = [line('a', 2), line('b', 1)];
    expect(merge(base, local, local)).toEqual({ a: 2, b: 1 });
  });
});

describe('the lines that are saved', () => {
  const id = '3f2b8c1e-0d4a-4b6f-9a53-1c2d3e4f5a6b';

  it('leaves out anything the server would refuse and caps the quantity', () => {
    const items = [
      { product: { id }, quantity: 80 },
      { product: { id: 'demo-product' }, quantity: 1 },
      { product: { id: '3f2b8c1e-0d4a-4b6f-9a53-1c2d3e4f5a6c' }, quantity: 0 },
    ];
    expect(cartLines(items)).toEqual([line(id, 50)]);
  });

  it('compares carts regardless of order', () => {
    expect(sameLines([line('a', 1), line('b', 2)], [line('b', 2), line('a', 1)])).toBe(true);
    expect(sameLines([line('a', 1)], [line('a', 2)])).toBe(false);
    expect(sameLines([line('a', 1)], [line('b', 1)])).toBe(false);
  });
});
