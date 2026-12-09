'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { useStore } from '../../context/StoreContext';
import { CartReviewView } from '../../views/CartReviewView';

export default function CartPage() {
  const router = useRouter();
  const { cart, updateQuantity, removeFromCart } = useStore();

  return (
    <CartReviewView
      cart={cart}
      onUpdateQuantity={updateQuantity}
      onRemoveItem={removeFromCart}
      onProceedToCheckout={() => router.push('/checkout')}
      onContinueShopping={() => router.push('/catalog')}
      discountPercent={0}
    />
  );
}
