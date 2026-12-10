'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@spaceborn/web-core/api';
import { useAuth } from '@spaceborn/web-core/auth';
import type { CatalogOffer } from '@spaceborn/web-core/types';
import { ChevronLeft, ChevronRight, Flame, Plus, Minus, RotateCcw, Sparkles, Zap } from 'lucide-react';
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
  bought_together: 'Bought together',
  your_category: 'For you',
  your_price_range: 'Your budget',
  popular: 'Popular nearby',
  buy_again: 'Bought before',
};

const press = 'transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96]';

interface RecommendedRailProps {
  /** Home shows "Buy again" and "Recommended for you"; the cart shows "You might have missed". */
  variant: 'home' | 'cart';
}

/**
 * Personal picks from GET /v1/me/recommendations, laid out like a quick-commerce shelf: rows that
 * scroll sideways, cards with a one-tap Add. Signed-in shoppers only; a failed request just hides it.
 */
export const RecommendedRail: React.FC<RecommendedRailProps> = ({ variant }) => {
  const router = useRouter();
  const { user } = useAuth();
  const { location, cart, addToCart, setSelectedProduct, setQuickViewProduct } = useStore();
  const [picks, setPicks] = useState<Picks | null>(null);
  const [loading, setLoading] = useState(false);

  // Sorted and de-duplicated so changing a quantity does not refetch; adding a new item does.
  const cartKey = useMemo(() => [...new Set(cart.map((i) => i.product.id))].sort().slice(0, 20).join(','), [cart]);

  useEffect(() => {
    if (!user) {
      setPicks(null);
      return;
    }
    let live = true;
    const at = `lat=${location.latitude}&lng=${location.longitude}`;
    setLoading((had) => had || picks === null);
    const timer = setTimeout(() => {
      api<Picks>(`/me/recommendations?${at}&limit=${variant === 'cart' ? 8 : 12}${cartKey ? `&cart=${cartKey}` : ''}`)
        .then((res) => live && setPicks(res))
        .catch(() => live && setPicks(null))
        .finally(() => live && setLoading(false));
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, location.latitude, location.longitude, cartKey, variant]);

  if (!user) return null;
  if (loading && !picks) return <RailSkeleton compact={variant === 'cart'} />;
  if (!picks) return null;

  const open = (p: Product) => {
    setSelectedProduct(p);
    router.push(`/product/${p.id}`);
  };
  const quantityOf = (id: string) => cart.find((i) => i.product.id === id)?.quantity ?? 0;

  if (variant === 'cart') {
    if (picks.recommended.length === 0) return null;
    return (
      <section aria-label="You might have missed" className="rounded-2xl bg-sb-card p-4 ring-1 ring-sb-line/70 sm:p-5">
        <RailHeading icon={<Sparkles className="h-4 w-4" />} title="You might have missed" subtitle="Shoppers often add these with what's in your cart" />
        <Shelf label="You might have missed">
          {picks.recommended.map((offer) => (
            <MiniCard key={offer.id} offer={offer} quantity={quantityOf(offer.id)} onOpen={open} onAdd={addToCart} />
          ))}
        </Shelf>
      </section>
    );
  }

  return (
    <>
      {picks.buyAgain.length > 0 && (
        <section aria-label="Buy again" className="pt-2 sm:pt-4">
          <RailHeading icon={<RotateCcw className="h-4 w-4" />} title="Buy again" subtitle="Reorder in a tap, in stock near you" />
          <Shelf label="Buy again">
            {picks.buyAgain.map((offer) => (
              <MiniCard key={offer.id} offer={offer} quantity={quantityOf(offer.id)} onOpen={open} onAdd={addToCart} />
            ))}
          </Shelf>
        </section>
      )}
      {picks.recommended.length > 0 && (
        <section aria-label="Recommended for you" className="pt-2 sm:pt-4">
          <RailHeading icon={<Sparkles className="h-4 w-4" />} title="Recommended for you" subtitle="From your orders, your usual budget and your cart" />
          <Shelf label="Recommended for you">
            {picks.recommended.map((offer) => (
              <div key={offer.id} className="flex w-[164px] shrink-0 snap-start flex-col gap-1.5 sm:w-[200px]">
                <ReasonChip reason={offer.reason} className="self-start" />
                <ProductCard
                  product={toProduct(offer)}
                  onSelect={open}
                  onAddToCart={addToCart}
                  onQuickView={setQuickViewProduct}
                  cartQuantity={quantityOf(offer.id)}
                />
              </div>
            ))}
          </Shelf>
        </section>
      )}
    </>
  );
};

function RailHeading({ icon, title, subtitle }: { icon: React.ReactNode; title: string; subtitle: string }) {
  return (
    <div className="mb-3 flex items-center gap-2.5 sm:mb-4">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sb-brand-soft text-sb-brand">{icon}</span>
      <div className="min-w-0">
        <h2 className="text-lg font-bold tracking-tight text-sb-ink sm:text-xl">{title}</h2>
        <p className="truncate text-xs text-sb-muted sm:text-sm">{subtitle}</p>
      </div>
    </div>
  );
}

/** A sideways-scrolling row: swipe on phones, arrow buttons on wider screens. */
/**
 * "Trending near you" from GET /v1/catalog/trending: what shoppers in this area opened and bought in
 * the last hour, counted by a Kafka consumer group. Shown to everyone, signed in or not; an empty or
 * failed answer hides the shelf.
 */
export const TrendingRail: React.FC = () => {
  const router = useRouter();
  const { location, cart, addToCart, setSelectedProduct, setQuickViewProduct } = useStore();
  const [items, setItems] = useState<CatalogOffer[] | null>(null);

  useEffect(() => {
    let live = true;
    api<{ trending: CatalogOffer[] }>(`/catalog/trending?lat=${location.latitude}&lng=${location.longitude}&limit=12`)
      .then((res) => live && setItems(res.trending))
      .catch(() => live && setItems(null));
    return () => {
      live = false;
    };
  }, [location.latitude, location.longitude]);

  if (!items || items.length < 3) return null;
  const open = (p: Product) => {
    setSelectedProduct(p);
    router.push(`/product/${p.id}`);
  };
  const quantityOf = (id: string) => cart.find((i) => i.product.id === id)?.quantity ?? 0;

  return (
    <section aria-label="Trending near you" className="pt-2 sm:pt-4">
      <RailHeading icon={<Flame className="h-4 w-4" />} title="Trending near you" subtitle="What shoppers around you opened and bought in the last hour" />
      <Shelf label="Trending near you">
        {items.map((offer, i) => (
          <div key={offer.id} className="flex w-[164px] shrink-0 snap-start flex-col gap-1.5 sm:w-[200px]">
            <span className="pointer-events-none self-start rounded-md bg-orange-50 px-1.5 py-0.5 text-[10px] font-bold text-orange-700 ring-1 ring-orange-600/15">
              #{i + 1} nearby
            </span>
            <ProductCard
              product={toProduct(offer)}
              onSelect={open}
              onAddToCart={addToCart}
              onQuickView={setQuickViewProduct}
              cartQuantity={quantityOf(offer.id)}
            />
          </div>
        ))}
      </Shelf>
    </section>
  );
};

function Shelf({ label, children }: { label: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: false });

  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const start = el.scrollLeft <= 4;
    const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 4;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  };
  const count = React.Children.count(children);
  useEffect(() => {
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [count]);

  const scroll = (dir: 1 | -1) => {
    const el = ref.current;
    if (!el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollBy({ left: dir * el.clientWidth * 0.85, behavior: reduce ? 'auto' : 'smooth' });
  };

  const arrow =
    'absolute top-1/2 z-10 hidden h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-white text-sb-ink shadow-md ring-1 ring-sb-line hover:text-sb-brand focus-visible:outline-2 focus-visible:outline-sb-brand sm:flex cursor-pointer';
  return (
    <div className="relative">
      <div
        ref={ref}
        onScroll={measure}
        role="list"
        aria-label={label}
        className="-mx-3 flex snap-x snap-mandatory gap-2.5 overflow-x-auto scroll-px-3 px-3 pb-2 [scrollbar-width:none] sm:-mx-1 sm:gap-3 sm:px-1 [&::-webkit-scrollbar]:hidden"
      >
        {React.Children.map(children, (child) => <div role="listitem" className="contents">{child}</div>)}
      </div>
      {!edges.start && (
        <button type="button" onClick={() => scroll(-1)} aria-label={`Scroll ${label} back`} className={`${arrow} -left-3 ${press}`}>
          <ChevronLeft className="h-5 w-5" />
        </button>
      )}
      {!edges.end && (
        <button type="button" onClick={() => scroll(1)} aria-label={`Scroll ${label} forward`} className={`${arrow} -right-3 ${press}`}>
          <ChevronRight className="h-5 w-5" />
        </button>
      )}
    </div>
  );
}

function ReasonChip({ reason, className = '' }: { reason: Reason; className?: string }) {
  return (
    <span className={`pointer-events-none rounded-md bg-sb-brand-soft px-1.5 py-0.5 text-[10px] font-bold text-sb-brand ring-1 ring-sb-brand/15 ${className}`}>
      {REASON_LABEL[reason] ?? 'For you'}
    </span>
  );
}

/** A compact tile for reorders and cart add-ons: picture, price, and Add that becomes a stepper. */
function MiniCard({
  offer,
  quantity,
  onOpen,
  onAdd,
}: {
  offer: Offer;
  quantity: number;
  onOpen: (p: Product) => void;
  onAdd: (p: Product, qty?: number) => void;
}) {
  const product = useMemo(() => toProduct(offer), [offer]);
  const [img, setImg] = useState(product.image || '/spaceborn-logo.svg');
  const max = Math.max(0, product.stock);
  return (
    <article className="flex w-[132px] shrink-0 snap-start flex-col rounded-xl bg-sb-canvas/60 p-2 ring-1 ring-sb-line/70 sm:w-[148px]">
      <button type="button" onClick={() => onOpen(product)} className="text-left cursor-pointer" aria-label={`Open ${product.name}`}>
        <div className="relative aspect-square overflow-hidden rounded-lg bg-white">
          <img src={img} alt="" loading="lazy" onError={() => setImg('/spaceborn-logo.svg')} className="h-full w-full object-contain p-2 mix-blend-multiply" />
          <ReasonChip reason={offer.reason} className="absolute left-1.5 top-1.5" />
        </div>
        <p className="mt-1.5 inline-flex items-center gap-0.5 text-[10px] font-semibold text-sb-brand">
          <Zap className="h-3 w-3 fill-current" />
          {product.deliveryMins} min
        </p>
        <h3 className="line-clamp-2 min-h-[2.25rem] text-[12px] font-medium leading-tight text-sb-ink">{product.name}</h3>
      </button>
      <div className="mt-1.5 flex items-center justify-between gap-1">
        <span className="text-sm font-bold tabular-nums text-sb-ink">₹{product.price.toLocaleString('en-IN')}</span>
        {quantity === 0 ? (
          <button
            type="button"
            onClick={() => onAdd(product, 1)}
            disabled={max === 0}
            aria-label={`Add ${product.name} to cart`}
            className={`h-7 rounded-lg border border-sb-brand bg-white px-3 text-[11px] font-bold uppercase text-sb-brand hover:bg-sb-brand hover:text-white disabled:border-sb-line disabled:text-sb-muted cursor-pointer ${press}`}
          >
            {max === 0 ? 'Sold out' : 'Add'}
          </button>
        ) : (
          <div className="flex h-7 items-center rounded-lg bg-sb-brand text-white">
            <button type="button" onClick={() => onAdd(product, -1)} aria-label={`Remove one ${product.name}`} className={`flex h-7 w-6 items-center justify-center cursor-pointer ${press}`}>
              <Minus className="h-3 w-3" strokeWidth={3} />
            </button>
            <span className="min-w-4 text-center text-xs font-bold tabular-nums" aria-live="polite">{quantity}</span>
            <button
              type="button"
              onClick={() => onAdd(product, 1)}
              disabled={quantity >= max}
              aria-label={`Add one more ${product.name}`}
              className={`flex h-7 w-6 items-center justify-center disabled:opacity-40 cursor-pointer ${press}`}
            >
              <Plus className="h-3 w-3" strokeWidth={3} />
            </button>
          </div>
        )}
      </div>
    </article>
  );
}

function RailSkeleton({ compact }: { compact: boolean }) {
  return (
    <div className="pt-2 sm:pt-4" aria-hidden="true">
      <div className="mb-4 h-6 w-48 animate-pulse rounded-md bg-sb-line/60 motion-reduce:animate-none" />
      <div className="flex gap-3 overflow-hidden">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className={`${compact ? 'h-[200px] w-[132px]' : 'h-[290px] w-[164px] sm:w-[200px]'} shrink-0 animate-pulse rounded-2xl bg-sb-line/50 motion-reduce:animate-none`} />
        ))}
      </div>
    </div>
  );
}
