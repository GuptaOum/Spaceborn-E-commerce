'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { useStore } from '../../context/StoreContext';
import { CartReviewView } from '../../views/CartReviewView';
import { RecommendedRail } from '../../components/RecommendedRail';

export default function CartPage() {
  const router = useRouter();
  const { cart, updateQuantity, removeFromCart } = useStore();

  return (
    <>
    <CartReviewView
      cart={cart}
      onUpdateQuantity={updateQuantity}
      onRemoveItem={removeFromCart}
      onProceedToCheckout={() => router.push('/checkout')}
      onContinueShopping={() => router.push('/catalog')}
      discountPercent={0}
    />
    {cart.length > 0 && (
      <div className="bg-sb-canvas pb-24">
        <div className="mx-auto max-w-7xl px-3 sm:px-4">
          <RecommendedRail variant="cart" />
        </div>
      </div>
    )}
    </>
  );
}
