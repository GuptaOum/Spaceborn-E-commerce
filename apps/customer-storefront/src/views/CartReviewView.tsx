'use client';
import React from 'react';
import { CartItem } from '../types';
import { estimateTotals, FREE_DELIVERY_THRESHOLD } from '../lib/pricing';
import { CartDispatches } from '../components/CartDispatches';
import { CheckoutSteps, Panel, SummaryRow, SummaryTotal, press, primaryButton, rupees } from '../components/CheckoutShell';
import { Trash2, ArrowRight, ShieldCheck, Tag, ShoppingBag, Minus, Plus } from 'lucide-react';

interface CartReviewViewProps {
  cart: CartItem[];
  onUpdateQuantity: (productId: string, qty: number) => void;
  onRemoveItem: (productId: string) => void;
  onProceedToCheckout: () => void;
  onContinueShopping: () => void;
  discountPercent: number;
}

export const CartReviewView: React.FC<CartReviewViewProps> = ({
  cart,
  onUpdateQuantity,
  onRemoveItem,
  onProceedToCheckout,
  onContinueShopping,
  discountPercent,
}) => {
  const itemsTotal = cart.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const units = cart.reduce((s, i) => s + i.quantity, 0);
  const discountAmount = (itemsTotal * discountPercent) / 100;
  const totals = estimateTotals(itemsTotal - discountAmount);

  if (cart.length === 0) {
    return (
      <div className="min-h-screen bg-sb-canvas py-12">
        <div className="mx-auto max-w-md px-4">
          <Panel>
            <div className="space-y-3 py-6 text-center">
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-sb-brand-soft text-sb-brand">
                <ShoppingBag className="h-7 w-7" />
              </div>
              <h1 className="text-lg font-bold text-sb-ink">Your cart is empty</h1>
              <p className="text-sm text-sb-muted">Browse parts in stock at shops near you.</p>
              <button onClick={onContinueShopping} className={`${primaryButton} mx-auto mt-2 w-auto px-6`}>
                Browse products
              </button>
            </div>
          </Panel>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-sb-canvas py-4 text-sb-ink sm:py-8">
      <div className="mx-auto max-w-6xl px-3 sm:px-4">
        <CheckoutSteps current={1} />

        <div className="grid grid-cols-1 items-start gap-4 sm:gap-6 lg:grid-cols-12">
          <div className="space-y-4 sm:space-y-6 lg:col-span-8">
            <Panel
              step={1}
              title={`Your cart · ${units} ${units === 1 ? 'item' : 'items'}`}
              flush
              action={
                <button onClick={onContinueShopping} className={`text-xs font-bold text-sb-brand hover:underline cursor-pointer ${press}`}>
                  + Add more
                </button>
              }
            >
              <div className="border-b border-sb-line/40 px-4 py-3 sm:px-5">
                <CartDispatches cart={cart} />
              </div>
              <ul className="divide-y divide-sb-line/40">
                {cart.map((item) => {
                  const lineTotal = item.unitPrice * item.quantity;
                  return (
                    <li key={item.product.id} className="flex items-center gap-3 p-4 sm:gap-4 sm:p-5">
                      <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-sb-line/50 bg-white p-1.5 sm:h-20 sm:w-20">
                        <img src={item.product.image} alt={item.product.name} className="max-h-full max-w-full object-contain" />
                      </div>

                      <div className="min-w-0 flex-1">
                        <h3 className="line-clamp-2 text-sm font-semibold leading-snug text-sb-ink">{item.product.name}</h3>
                        <p className="mt-0.5 text-xs text-sb-muted">
                          {rupees(item.unitPrice)} each · {item.product.stock} in stock
                        </p>
                        <div className="mt-2 flex items-center gap-3">
                          <div className="flex items-center overflow-hidden rounded-lg border border-sb-line/70 bg-white">
                            <button
                              onClick={() => onUpdateQuantity(item.product.id, item.quantity - 1)}
                              aria-label={`One fewer ${item.product.name}`}
                              className={`flex h-8 w-8 items-center justify-center text-sb-muted hover:bg-sb-brand-soft hover:text-sb-brand cursor-pointer ${press}`}
                            >
                              <Minus className="h-3.5 w-3.5" />
                            </button>
                            <span className="w-8 text-center text-sm font-bold tabular-nums">{item.quantity}</span>
                            <button
                              onClick={() => onUpdateQuantity(item.product.id, item.quantity + 1)}
                              aria-label={`One more ${item.product.name}`}
                              className={`flex h-8 w-8 items-center justify-center text-sb-muted hover:bg-sb-brand-soft hover:text-sb-brand cursor-pointer ${press}`}
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          </div>
                          <button
                            onClick={() => onRemoveItem(item.product.id)}
                            className={`flex items-center gap-1 text-xs font-semibold text-sb-muted hover:text-[#e2434b] cursor-pointer ${press}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" /> Remove
                          </button>
                        </div>
                      </div>

                      <span className="shrink-0 self-start text-base font-bold tabular-nums text-sb-ink">{rupees(lineTotal)}</span>
                    </li>
                  );
                })}
              </ul>
            </Panel>

            <Panel>
              <div className="flex items-center gap-3 text-sm text-sb-muted">
                <Tag className="h-4 w-4 shrink-0" />
                Coupons are not available yet.
              </div>
            </Panel>
          </div>

          <aside className="space-y-4 lg:sticky lg:top-24 lg:col-span-4">
            <Panel title="Order summary">
              <div className="space-y-2.5">
                <SummaryRow label="Items" value={rupees(itemsTotal)} />
                {discountAmount > 0 && <SummaryRow label={`Coupon (${discountPercent}%)`} value={`−${rupees(discountAmount)}`} tone="good" />}
                <SummaryRow
                  label="Delivery"
                  value={totals.freeDelivery ? 'Free' : `from ${rupees(totals.deliveryFrom)}`}
                  tone={totals.freeDelivery ? 'good' : undefined}
                />
                <SummaryRow label="Platform fee" value={rupees(totals.platformFee)} />
                <SummaryTotal label="Estimated total" value={rupees(totals.estimatedTotal)} />
                <p className="text-xs text-sb-muted">
                  Prices include GST. Delivery is free above ₹{FREE_DELIVERY_THRESHOLD} per shop; the exact total is confirmed in the next step.
                </p>
              </div>

              <button onClick={onProceedToCheckout} className={`${primaryButton} mt-4`}>
                Continue to shipping <ArrowRight className="h-4 w-4" />
              </button>
              <p className="mt-3 flex items-center justify-center gap-1.5 text-xs text-sb-muted">
                <ShieldCheck className="h-4 w-4 text-sb-brand" /> Secure payment via Razorpay
              </p>
            </Panel>
          </aside>
        </div>
      </div>
    </div>
  );
};
