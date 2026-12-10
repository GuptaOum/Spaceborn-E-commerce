'use client';

import React, { useState, useEffect } from 'react';
import { Product } from '../types';
import { Zap, Plus, Minus, Star, Eye } from 'lucide-react';

interface ProductCardProps {
  product: Product;
  onSelect: (product: Product) => void;
  onAddToCart: (product: Product, quantity?: number) => void;
  onQuickView?: (product: Product) => void;
  cartQuantity?: number;
}

export const ProductCard: React.FC<ProductCardProps> = ({
  product,
  onSelect,
  onAddToCart,
  onQuickView,
  cartQuantity = 0,
}) => {
  const [quantity, setQuantity] = useState(cartQuantity);
  const [isAdded, setIsAdded] = useState(cartQuantity > 0);
  const [imgSrc, setImgSrc] = useState(product.image || '/spaceborn-logo.svg');
  const [isPopping, setIsPopping] = useState(false);

  const triggerPop = () => {
    setIsPopping(true);
    setTimeout(() => setIsPopping(false), 300);
  };

  useEffect(() => {
    setImgSrc(product.image || '/spaceborn-logo.svg');
  }, [product.image]);

  useEffect(() => {
    setQuantity(cartQuantity);
    setIsAdded(cartQuantity > 0);
  }, [cartQuantity]);

  const handleAdd = (e: React.MouseEvent) => {
    e.stopPropagation();
    triggerPop();
    setIsAdded(true);
    setQuantity(1);
    onAddToCart(product, 1);
  };

  const handleIncrement = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (quantity < product.stock) {
      triggerPop();
      setQuantity(quantity + 1);
      // addToCart adds to what is already in the cart, so the stepper sends the change, not the total.
      onAddToCart(product, 1);
    }
  };

  const handleDecrement = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (quantity > 1) {
      setQuantity(quantity - 1);
      onAddToCart(product, -1);
    } else {
      setIsAdded(false);
      setQuantity(0);
      onAddToCart(product, -quantity);
    }
  };

  const handleQuickViewClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onQuickView) {
      onQuickView(product);
    } else {
      onSelect(product);
    }
  };

  const deliveryTime = product.deliveryMins || 10;
  const isOurPick = Boolean(product.isChoice) || Boolean(product.badges?.includes('our_pick'));
  const discountPercent =
    product.originalPrice && product.originalPrice > product.price
      ? Math.round(((product.originalPrice - product.price) / product.originalPrice) * 100)
      : null;

  const ratingScore = product.rating || 0;
  const reviewsCount = product.reviewsCount || 0;

  const press = 'transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96]';

  return (
    <article
      onClick={() => onSelect(product)}
      className="group relative flex cursor-pointer flex-col overflow-hidden rounded-2xl bg-sb-card ring-1 ring-sb-line/70 transition-shadow duration-200 hover:shadow-[0_8px_24px_-12px_rgba(28,25,23,0.25)] hover:ring-sb-line"
    >
      {/* Image well: the product is the hero of the card */}
      <div className="relative aspect-[5/4] w-full overflow-hidden bg-sb-canvas/70">
        <img
          src={imgSrc}
          alt={product.name}
          className="h-full w-full object-contain p-3 mix-blend-multiply transition-transform duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:scale-[1.04]"
          loading="lazy"
          onError={() => setImgSrc('/spaceborn-logo.svg')}
        />

        <div className="absolute left-2 top-2 flex flex-col items-start gap-1">
          {discountPercent && discountPercent > 0 ? (
            <span className="rounded-md bg-sb-ink px-1.5 py-0.5 text-[10px] font-bold text-white">−{discountPercent}%</span>
          ) : null}
          {isOurPick && (
            <span className="rounded-md bg-white/90 px-1.5 py-0.5 text-[10px] font-bold text-amber-700 ring-1 ring-amber-200">★ Our pick</span>
          )}
        </div>

        {onQuickView && (
          <button
            onClick={handleQuickViewClick}
            className="absolute right-2 top-2 hidden h-8 w-8 items-center justify-center rounded-full bg-white/95 text-sb-ink opacity-0 shadow-sm ring-1 ring-sb-line transition-opacity duration-150 hover:text-sb-brand group-hover:opacity-100 focus-visible:opacity-100 md:flex cursor-pointer"
            title="Quick view"
            aria-label={`Quick view ${product.name}`}
          >
            <Eye className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Details */}
      <div className="flex flex-1 flex-col p-3 sm:p-3.5">
        <div className="mb-1.5 flex items-center gap-2 text-[11px] text-sb-muted">
          <span className="inline-flex items-center gap-0.5 font-semibold text-sb-brand">
            <Zap className="h-3 w-3 fill-current" />
            {deliveryTime} min
          </span>
          {reviewsCount > 0 && (
            <span className="inline-flex items-center gap-0.5">
              <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
              <span className="font-semibold text-sb-ink">{ratingScore}</span>
              <span>({reviewsCount})</span>
            </span>
          )}
          {product.stock > 0 && product.stock <= 5 && <span className="ml-auto font-semibold text-[#c2410c]">Only {product.stock} left</span>}
        </div>

        <h3 className="mb-3 line-clamp-2 min-h-[2.5rem] text-[13px] font-medium leading-snug text-sb-ink sm:text-sm">{product.name}</h3>

        <div className="mt-auto flex items-end justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-1.5">
              <span className="text-base font-bold tabular-nums text-sb-ink">₹{product.price.toLocaleString('en-IN')}</span>
              {product.originalPrice && product.originalPrice > product.price && (
                <span className="text-xs tabular-nums text-sb-muted line-through">₹{product.originalPrice.toLocaleString('en-IN')}</span>
              )}
            </div>
            <span className="text-[10px] text-sb-muted">incl. GST</span>
          </div>

          <div onClick={(e) => e.stopPropagation()} className="h-9 w-[84px] shrink-0">
            {product.stock > 0 ? (
              !isAdded || quantity === 0 ? (
                <button
                  type="button"
                  onClick={handleAdd}
                  aria-label={`Add ${product.name} to cart`}
                  className={`flex h-full w-full items-center justify-center gap-1 rounded-full bg-sb-ink text-xs font-semibold text-white hover:bg-sb-brand cursor-pointer ${press} ${isPopping ? 'scale-[0.96]' : ''}`}
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={2.5} /> Add
                </button>
              ) : (
                <div className={`flex h-full w-full items-center justify-between rounded-full bg-sb-brand px-1 text-white ${press} ${isPopping ? 'scale-[0.96]' : ''}`}>
                  <button
                    type="button"
                    onClick={handleDecrement}
                    className={`flex h-7 w-7 items-center justify-center rounded-full hover:bg-black/15 cursor-pointer ${press}`}
                    title="Decrease"
                    aria-label="Decrease"
                  >
                    <Minus className="h-3.5 w-3.5" strokeWidth={2.5} />
                  </button>
                  <span className="text-sm font-bold tabular-nums">{quantity}</span>
                  <button
                    type="button"
                    onClick={handleIncrement}
                    disabled={quantity >= product.stock}
                    className={`flex h-7 w-7 items-center justify-center rounded-full hover:bg-black/15 disabled:opacity-30 cursor-pointer ${press}`}
                    title="Increase"
                    aria-label="Increase"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={2.5} />
                  </button>
                </div>
              )
            ) : (
              <span className="flex h-full w-full items-center justify-center rounded-full bg-sb-canvas text-[11px] font-semibold text-sb-muted">Sold out</span>
            )}
          </div>
        </div>
      </div>
    </article>
  );
};
