// How a cart on this device is combined with the copy saved for the account. Pure functions, no
// imports: the API's test suite covers them.

export interface CartLine {
  productId: string;
  quantity: number;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Both match what PUT /v1/me/cart accepts.
const MAX_LINES = 100;
const MAX_PER_LINE = 50;

/** The part of a cart that is saved for the account: only lines the server will accept. */
export function cartLines(items: { product: { id: string }; quantity: number }[]): CartLine[] {
  return items
    .filter((i) => UUID.test(i.product.id) && i.quantity >= 1)
    .slice(0, MAX_LINES)
    .map((i) => ({ productId: i.product.id, quantity: Math.min(Math.floor(i.quantity), MAX_PER_LINE) }));
}

const toMap = (lines: CartLine[]) => new Map(lines.map((l) => [l.productId, l.quantity]));

/** Same products and quantities. Order does not matter. */
export function sameLines(a: CartLine[], b: CartLine[]): boolean {
  const other = toMap(b);
  return a.length === b.length && a.every((l) => other.get(l.productId) === l.quantity);
}

/**
 * Three-way merge. `base` is the cart both sides last agreed on. Whichever side changed a product
 * since then wins, removals included. If both did, this device wins, except that a product new to both
 * (a guest cart meeting a saved one) keeps the larger quantity. Repeating a merge never adds twice.
 */
export function mergeLines(base: CartLine[], local: CartLine[], remote: CartLine[]): CartLine[] {
  const [b, l, r] = [toMap(base), toMap(local), toMap(remote)];
  const merged: CartLine[] = [];
  for (const productId of new Set([...l.keys(), ...r.keys()])) {
    const was = b.get(productId) ?? 0;
    const here = l.get(productId) ?? 0;
    const there = r.get(productId) ?? 0;
    let quantity = here;
    if (here === was) quantity = there;
    else if (there !== was && was === 0) quantity = Math.max(here, there);
    if (quantity > 0) merged.push({ productId, quantity });
  }
  return merged;
}
