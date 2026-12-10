'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@spaceborn/web-core/api';
import { useAuth } from '@spaceborn/web-core/auth';
import type { CatalogOffer } from '@spaceborn/web-core/types';
import { Sparkles, RotateCcw } from 'lucide-react';
import { toProduct, useStore } from '../context/StoreContext';
import { ProductCard } from './ProductCard';
import type { Product } from '../types';

type Reason = 'bought_together' | 'your_category' | 'your_price_range' | 'popular' | 'buy_again';
type Offer = CatalogOffer & { reason: Reason };
interface Picks {
  recommended: Offer[];
  buyAgain: Offer[];
}

const REASON_LABEL: Record<Reason, string> = {
  bought_together: 'Often bought together',
  your_category: 'Matches what you buy',
  your_price_range: 'In your price range',
  popular: 'Popular nearby',
  buy_again: 'You bought this before',
};

interface RecommendedRailProps {
  /** Home shows "for you" and "buy again"; the cart shows only what goes with the cart. */
  variant: 'home' | 'cart';
}

/**
 * Personal picks from GET /v1/me/recommendations. Signed-in shoppers only; the rail is simply absent
 * when there is nothing to show or the request fails, so it never blocks the page.
 */
export const RecommendedRail: React.FC<RecommendedRailProps> = ({ variant }) => {
  const router = useRouter();
  const { user } = useAuth();
  const { location, cart, addToCart, setSelectedProduct, setQuickViewProduct } = useStore();
  const [picks, setPicks] = useState<Picks | null>(null);

  // Sorted so adding a second unit of the same item does not refetch.
  const cartKey = useMemo(() => [...new Set(cart.map((i) => i.product.id))].sort().slice(0, 20).join(','), [cart]);

  useEffect(() => {
    if (!user) {
      setPicks(null);
      return;
    }
    let live = true;
    const at = `lat=${location.latitude}&lng=${location.longitude}`;
    const timer = setTimeout(() => {
      api<Picks>(`/me/recommendations?${at}&limit=${variant === 'cart' ? 8 : 10}${cartKey ? `&cart=${cartKey}` : ''}`)
        .then((res) => live && setPicks(res))
        .catch(() => live && setPicks(null));
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [user, location.latitude, location.longitude, cartKey, variant]);

  if (!user || !picks) return null;

  const open = (p: Product) => {
    setSelectedProduct(p);
    router.push(`/product/${p.id}`);
  };
  const quantityOf = (id: string) => cart.find((i) => i.product.id === id)?.quantity ?? 0;

  const rail = (title: string, subtitle: string, icon: React.ReactNode, offers: Offer[]) =>
    offers.length === 0 ? null : (
      <section className="pt-2 sm:pt-4" aria-label={title}>
        <div className="mb-4 flex items-end gap-3 sm:mb-5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sb-brand-soft text-sb-brand">{icon}</span>
          <div>
            <h2 className="text-xl font-bold tracking-tight text-sb-ink sm:text-2xl">{title}</h2>
            <p className="mt-0.5 text-sm text-sb-muted">{subtitle}</p>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5">
          {offers.map((offer) => {
            const product = toProduct(offer);
            return (
              <div key={offer.id} className="flex flex-col gap-1.5">
                <span className="self-start rounded-full bg-sb-card px-2.5 py-0.5 text-[11px] font-semibold text-sb-muted ring-1 ring-sb-line">
                  {REASON_LABEL[offer.reason] ?? 'Picked for you'}
                </span>
                <ProductCard
                  product={product}
                  onSelect={open}
                  onAddToCart={addToCart}
                  onQuickView={setQuickViewProduct}
                  cartQuantity={quantityOf(offer.id)}
                />
              </div>
            );
          })}
        </div>
      </section>
    );

  if (variant === 'cart') {
    return rail('Goes well with your cart', 'Based on what other shoppers bought together', <Sparkles className="h-5 w-5" />, picks.recommended);
  }
  return (
    <>
      {rail('Buy again', 'Things you have ordered before, in stock near you', <RotateCcw className="h-5 w-5" />, picks.buyAgain)}
      {rail('Recommended for you', 'Picked from your orders, your usual price range and your cart', <Sparkles className="h-5 w-5" />, picks.recommended)}
    </>
  );
};
