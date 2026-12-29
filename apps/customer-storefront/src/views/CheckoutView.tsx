'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, ArrowLeft, Building2, CheckCircle2, Loader2, Lock, ShieldCheck, Store } from 'lucide-react';
import { api, ApiError, newIdempotencyKey } from '@spaceborn/web-core/api';
import { useDraft } from '@spaceborn/web-core/use-draft';
import { cityKey } from '@spaceborn/web-core/city';
import type { CartResolution, CheckoutPayment, Order } from '@spaceborn/web-core/types';
import { useStore } from '../context/StoreContext';
import { payWithRazorpay } from '../lib/razorpay';
import type { AppView } from '../types';
import { CheckoutSteps, Panel, SummaryRow, SummaryTotal, fieldClass, press, primaryButton, rupees } from '../components/CheckoutShell';

interface PlaceOrderResponse {
  order: Order;
  payment: CheckoutPayment;
}

interface CheckoutViewProps {
  onNavigate?: (view: AppView) => void;
}

interface AddressForm {
  fullName: string;
  phone: string;
  line1: string;
  line2: string;
  landmark: string;
  city: string;
  pincode: string;
}

const normalizePhone = (value: string) => value.replace(/\D/g, '').slice(-10);

export function CheckoutView({ onNavigate }: CheckoutViewProps) {
  const router = useRouter();
  const { cart, clearCart, removeFromCart, currentUser, authLoading, location, catalogStatus, gstDetails, setGstDetails } = useStore();
  const [resolution, setResolution] = useState<CartResolution | null>(null);
  const [resolving, setResolving] = useState(false);

  const [address, setAddress, clearAddress] = useDraft<AddressForm>('checkout:address', {
    fullName: '',
    phone: '',
    line1: '',
    line2: '',
    landmark: '',
    city: location.label === 'Current location' ? '' : location.label,
    pincode: location.pincode,
  });
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingStep, setProcessingStep] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // One key per checkout attempt so a double click or retry never creates two orders.
  const idempotencyKey = useRef(newIdempotencyKey());
  // Placed but not paid yet: the customer closed Razorpay or the payment failed.
  const unpaidOrder = useRef<string | null>(null);

  const subtotal = cart.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);

  useEffect(() => {
    if (!currentUser) return;
    setAddress((a) => ({ ...a, fullName: a.fullName || currentUser.fullName, phone: a.phone || currentUser.phone }));
  }, [currentUser]);

  // Ask the server which nearby store would take this cart, so fees and ETA are exact before paying.
  const [priceCheck, setPriceCheck] = useState(0);
  const cartKey = cart.map((i) => `${i.product.id}:${i.quantity}`).join(',');
  useEffect(() => {
    if (!cart.length) return;
    const controller = new AbortController();
    setResolving(true);
    api<CartResolution>('/catalog/resolve', {
      method: 'POST',
      signal: controller.signal,
      body: { lat: location.latitude, lng: location.longitude, items: cart.map((i) => ({ productId: i.product.id, quantity: i.quantity })) },
    })
      .then(setResolution)
      .catch((err) => {
        if (!(err instanceof ApiError && err.status === 0)) setResolution(null);
      })
      .finally(() => setResolving(false));
    return () => controller.abort();
  }, [cartKey, location.latitude, location.longitude, cart.length, priceCheck]);

  // A key stands for one cart and one address. Once either changes the next attempt is a new
  // checkout, and the unpaid one is cancelled so its stock and reservation are not left hanging.
  const checkoutBody = `${cartKey}|${JSON.stringify(address)}|${location.latitude},${location.longitude}`;
  useEffect(() => {
    idempotencyKey.current = newIdempotencyKey();
    const stale = unpaidOrder.current;
    if (!stale) return;
    unpaidOrder.current = null;
    void api<{ order: Order }>(`/orders/${stale}`)
      .then(({ order }) =>
        order.status === 'pending_payment'
          ? api(`/orders/${stale}/cancel`, { method: 'POST', body: { reason: 'Changed the cart or address before paying' } })
          : undefined,
      )
      .catch(() => undefined);
  }, [checkoutBody]);

  const unavailable = new Set(resolution?.unavailable ?? []);
  const elsewhere = new Set(resolution?.elsewhere ?? []);
  const canOrder = Boolean(resolution?.store) && unavailable.size === 0 && elsewhere.size === 0;

  const navigateTo = (view: AppView) => (onNavigate ? onNavigate(view) : router.push(`/${view}`));
  const update = (field: keyof AddressForm, value: string) => setAddress((a) => ({ ...a, [field]: value }));

  const payOrder = async (placed: PlaceOrderResponse) => {
    setProcessingStep('Complete the payment in Razorpay…');
    const result = await payWithRazorpay(placed.payment, `Order #${placed.order.orderNumber}`, {
      name: address.fullName,
      email: currentUser?.email,
      contact: normalizePhone(address.phone),
    });
    setProcessingStep('Verifying payment…');
    await api('/payments/razorpay/verify', { method: 'POST', body: { orderId: placed.order.id, ...result } });
  };

  const handlePayment = async (event: React.FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);

    if (!currentUser) {
      router.push('/auth?next=/checkout');
      return;
    }
    if (!resolution?.store) {
      setErrorMessage('We do not deliver to your selected location yet. Change the location from the header.');
      return;
    }
    if (unavailable.size || elsewhere.size) {
      setErrorMessage('Remove the marked items to continue.');
      return;
    }
    if (!/^[6-9]\d{9}$/.test(normalizePhone(address.phone))) {
      setErrorMessage('Enter a valid 10-digit Indian mobile number.');
      return;
    }
    if (!/^\d{6}$/.test(address.pincode)) {
      setErrorMessage('Enter a valid 6-digit PIN code.');
      return;
    }
    // "Kanpur Nagar", "Civil Lines, Kanpur" and "kanpur" are the same city for this check.
    const typedCity = cityKey(address.city);
    const pinPlaces = [location.label, ...location.label.split(','), location.area ?? ''].map(cityKey).filter(Boolean);
    if (location.label !== 'Current location' && typedCity && pinPlaces.length > 0 && !pinPlaces.includes(typedCity)) {
      setErrorMessage(`The rider is sent to the pin in the header (${location.label}), not to the street you type. Set that pin to ${address.city}, or type ${location.label} as the city.`);
      return;
    }
    if (location.pincode && address.pincode !== location.pincode) {
      setErrorMessage(`The pin is in PIN ${location.pincode}. The rider goes there. Change the header location if the parcel should go to ${address.pincode}.`);
      return;
    }

    setIsProcessing(true);
    setProcessingStep('Reserving your items…');
    try {
      const placed = await api<PlaceOrderResponse>('/orders', {
        method: 'POST',
        idempotencyKey: idempotencyKey.current,
        body: {
          items: cart.map((item) => ({ productId: item.product.id, quantity: item.quantity })),
          expectedTotal: resolution.pricing?.grandTotal,
          address: {
            fullName: address.fullName.trim(),
            phone: normalizePhone(address.phone),
            line1: address.line1.trim(),
            line2: address.line2.trim() || undefined,
            landmark: address.landmark.trim() || undefined,
            city: address.city.trim(),
            pincode: address.pincode,
            latitude: location.latitude,
            longitude: location.longitude,
          },
        },
      });

      if (placed.order.status === 'pending_payment') {
        unpaidOrder.current = placed.order.id;
        if (placed.payment.provider === 'razorpay') {
          await payOrder(placed);
        } else {
          setProcessingStep('Confirming test payment…');
          await api('/payments/mock/confirm', { method: 'POST', body: { orderId: placed.order.id } });
        }
      } else if (placed.order.status === 'expired' || placed.order.status === 'cancelled') {
        idempotencyKey.current = newIdempotencyKey();
        setErrorMessage('That checkout expired before payment. Review the cart and place it again.');
        return;
      }

      unpaidOrder.current = null;
      clearCart();
      clearAddress();
      idempotencyKey.current = newIdempotencyKey();
      navigateTo('orders');
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        idempotencyKey.current = newIdempotencyKey();
        // Show the new total before the shopper is asked to pay it.
        if (error.code === 'price_changed') setPriceCheck((n) => n + 1);
        const details = error.details as { items?: { productId: string; reason?: string }[] } | undefined;
        if (details?.items?.length) {
          const split = details.items.filter((i) => i.reason === 'split_required').map((i) => i.productId);
          const gone = details.items.filter((i) => i.reason !== 'split_required').map((i) => i.productId);
          setResolution((r) => (r ? { ...r, unavailable: gone, elsewhere: split } : r));
        }
      }
      setErrorMessage(error instanceof Error ? error.message : 'Unable to complete checkout. Please retry.');
    } finally {
      setIsProcessing(false);
      setProcessingStep('');
    }
  };

  if (!cart.length) {
    return (
      <div className="min-h-screen bg-sb-canvas py-12">
        <div className="mx-auto max-w-md px-4">
          <Panel>
            <div className="space-y-3 py-6 text-center">
              <h1 className="text-lg font-bold text-sb-ink">Your cart is empty</h1>
              <button onClick={() => navigateTo('catalog')} className={`${primaryButton} mx-auto w-auto px-6`}>
                Browse products
              </button>
            </div>
          </Panel>
        </div>
      </div>
    );
  }

  const field = (label: string, key: keyof AddressForm, props: React.InputHTMLAttributes<HTMLInputElement> = {}, wide = false) => (
    <label className={`text-xs font-semibold text-sb-muted ${wide ? 'sm:col-span-2' : ''}`}>
      {label}
      <input className={fieldClass} value={address[key]} onChange={(e) => update(key, e.target.value)} {...props} />
    </label>
  );

  const handleGstinChange = (val: string) => {
    const gstin = val.toUpperCase().replace(/\s/g, '').slice(0, 15);
    const verified = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin);
    setGstDetails({ ...gstDetails, gstin, verified, stateCode: gstin.slice(0, 2) });
  };

  const units = cart.reduce((s, i) => s + i.quantity, 0);

  return (
    <div className="min-h-screen bg-sb-canvas py-4 text-sb-ink sm:py-8">
      <div className="mx-auto max-w-6xl px-3 sm:px-4">
        <CheckoutSteps current={isProcessing ? 3 : 2} />

        <form onSubmit={handlePayment} className="grid grid-cols-1 items-start gap-4 sm:gap-6 lg:grid-cols-12">
          <div className="space-y-4 sm:space-y-6 lg:col-span-8">
            {!authLoading && !currentUser && (
              <div className="rounded-xl border border-sb-line/60 bg-sb-card p-3 text-sm text-sb-ink">
                You need to{' '}
                <button type="button" onClick={() => router.push('/auth?next=/checkout')} className="font-bold text-sb-brand underline">
                  sign in
                </button>{' '}
                before placing an order.
              </div>
            )}

            {errorMessage && (
              <div role="alert" className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}

            <Panel
              step={2}
              title="Shipping address"
              action={
                <button type="button" onClick={() => navigateTo('cart')} className={`flex items-center gap-1 text-xs font-bold text-sb-muted hover:text-sb-ink cursor-pointer ${press}`}>
                  <ArrowLeft className="h-3.5 w-3.5" /> Back to cart
                </button>
              }
            >
              <p className="mb-4 text-xs text-sb-muted">
                The rider goes to the pin in the header ({location.label}), so City and PIN should match it.
                {resolution?.store
                  ? ` Arrives in about ${resolution.store.etaMinutes} min${(resolution.deliveries ?? 1) > 1 ? `, in ${resolution.deliveries} deliveries` : ''}.`
                  : resolving
                    ? ' Checking stock near you…'
                    : ''}
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                {field('Full name *', 'fullName', { autoComplete: 'name', required: true, minLength: 2 })}
                {field('Mobile number *', 'phone', { autoComplete: 'tel', type: 'tel', required: true, placeholder: '98765 43210' })}
                {field('Flat / house no., building, street *', 'line1', { autoComplete: 'address-line1', required: true, minLength: 3 }, true)}
                {field('Area / locality', 'line2', { autoComplete: 'address-line2' })}
                {field('Landmark', 'landmark')}
                {field('City *', 'city', { autoComplete: 'address-level2', required: true })}
                {field('PIN code *', 'pincode', { autoComplete: 'postal-code', inputMode: 'numeric', maxLength: 6, required: true })}
              </div>

              {/* GSTIN sits with the address it belongs to, inside the same step. */}
              <div className="mt-5 border-t border-sb-line/40 pt-4">
                <label className="flex cursor-pointer items-start justify-between gap-4">
                  <span className="flex items-start gap-2.5">
                    <Building2 className="mt-0.5 h-4 w-4 shrink-0 text-sb-brand" />
                    <span>
                      <span className="block text-sm font-semibold text-sb-ink">Buying for a business? Add your GSTIN</span>
                      <span className="block text-xs text-sb-muted">Optional. Prices already include GST; a GST tax invoice is not issued yet.</span>
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={gstDetails.enabled}
                    onChange={(e) => setGstDetails({ ...gstDetails, enabled: e.target.checked })}
                    className="peer sr-only"
                  />
                  <span
                    aria-hidden
                    className="relative mt-0.5 h-5 w-9 shrink-0 rounded-full bg-sb-line/70 transition-colors duration-150 peer-checked:bg-sb-brand peer-focus-visible:ring-2 peer-focus-visible:ring-sb-brand/30 after:absolute after:left-0.5 after:top-0.5 after:h-4 after:w-4 after:rounded-full after:bg-white after:shadow-sm after:transition-transform after:duration-200 after:ease-[cubic-bezier(0.23,1,0.32,1)] peer-checked:after:translate-x-4"
                  />
                </label>

                {gstDetails.enabled && (
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    <label className="text-xs font-semibold text-sb-muted">
                      Company / legal name
                      <input
                        className={fieldClass}
                        value={gstDetails.legalName}
                        onChange={(e) => setGstDetails({ ...gstDetails, legalName: e.target.value })}
                        placeholder="e.g. Apex Robotics Labs LLP"
                      />
                    </label>
                    <label className="text-xs font-semibold text-sb-muted">
                      <span className="flex items-center justify-between">
                        GSTIN (15 characters)
                        {gstDetails.verified && (
                          <span className="flex items-center gap-1 font-bold text-sb-brand">
                            <CheckCircle2 className="h-3 w-3" /> Valid format
                          </span>
                        )}
                      </span>
                      <input
                        className={`${fieldClass} font-mono uppercase tracking-wide`}
                        value={gstDetails.gstin}
                        onChange={(e) => handleGstinChange(e.target.value)}
                        placeholder="29AABCA9482Q1Z7"
                      />
                    </label>
                  </div>
                )}
              </div>
            </Panel>

            <Panel step={3} title="Payment">
              <div className="flex items-start gap-2.5 rounded-xl border border-sb-brand/20 bg-sb-brand-soft p-3.5 text-xs">
                <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-sb-brand" />
                <div>
                  <p className="text-sm font-semibold text-sb-brand">Pay securely via Razorpay</p>
                  <p className="mt-0.5 text-sb-muted">
                    UPI, cards, net banking and wallets. Prices and stock are confirmed the moment you pay; card details never touch Spaceborn
                    servers. Your order confirmation and payment receipt follow once payment clears.
                  </p>
                </div>
              </div>

              <button type="submit" disabled={isProcessing || catalogStatus !== 'ready' || resolving || !canOrder} className={`${primaryButton} mt-4`}>
                {isProcessing ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {processingStep || 'Processing…'}
                  </>
                ) : currentUser ? (
                  <>
                    <Lock className="h-4 w-4" />
                    {resolution?.pricing ? `Pay ${rupees(resolution.pricing.grandTotal)}` : 'Place order & pay'}
                  </>
                ) : (
                  'Sign in to place order'
                )}
              </button>
            </Panel>
          </div>

          <aside className="space-y-4 lg:sticky lg:top-24 lg:col-span-4">
            <Panel title={`Order summary · ${units} ${units === 1 ? 'item' : 'items'}`}>
              <ul className="max-h-56 space-y-2.5 overflow-y-auto">
                {cart.map((item) => {
                  const line = resolution?.lines.find((l) => l.productId === item.product.id);
                  const price = line?.unitPrice ?? item.unitPrice;
                  const splitOnly = elsewhere.has(item.product.id);
                  const missing = unavailable.has(item.product.id) || splitOnly;
                  return (
                    <li key={item.product.id} className="text-sm">
                      <div className="flex justify-between gap-3">
                        <span className={`truncate ${missing ? 'text-[#e2434b] line-through' : 'text-sb-muted'}`}>
                          {item.quantity}× {item.product.name}
                        </span>
                        <span className="shrink-0 font-semibold tabular-nums text-sb-ink">{rupees(price * item.quantity)}</span>
                      </div>
                      {missing && (
                        <button type="button" onClick={() => removeFromCart(item.product.id)} className="mt-0.5 text-xs font-semibold text-[#e2434b] underline cursor-pointer">
                          {splitOnly
                            ? `Only ${line?.available ?? 0} in stock at the store covering the rest of this cart · remove or reduce`
                            : (line?.available ?? 0) > 0
                              ? `Only ${line?.available} available near you · remove or reduce`
                              : 'Not available near you right now · remove'}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>

              <div className="mt-4 space-y-2.5 border-t border-sb-line/40 pt-3">
                {resolution?.pricing ? (
                  <>
                    <SummaryRow label="Items" value={rupees(resolution.pricing.itemsTotal)} />
                    <SummaryRow
                      label={`Delivery${(resolution.deliveries ?? 1) > 1 ? ` · ${resolution.deliveries} dispatches` : ''}`}
                      value={resolution.pricing.deliveryFee === 0 ? 'Free' : rupees(resolution.pricing.deliveryFee)}
                      tone={resolution.pricing.deliveryFee === 0 ? 'good' : undefined}
                    />
                    <SummaryRow label="Platform fee" value={rupees(resolution.pricing.platformFee)} />
                    <SummaryTotal label="To pay" value={rupees(resolution.pricing.grandTotal)} />
                  </>
                ) : (
                  <SummaryTotal label="Items" value={rupees(subtotal)} />
                )}
                <p className="text-xs text-sb-muted">
                  Prices include GST. Delivery is free above ₹499 per dispatch; when parts come from more than one shop, each is a separate
                  delivery. The platform fee is charged once.
                </p>
              </div>
            </Panel>

            {resolution?.dispatches && resolution.dispatches.length > 0 && canOrder && (
              <Panel title="Delivered from">
                <div className="space-y-2">
                  {resolution.dispatches.map((dispatch, i) => (
                    <div key={`${dispatch.storeName}-${i}`} className="rounded-xl border border-sb-line/50 bg-white p-3 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <span className="flex items-start gap-1.5 text-sb-ink">
                          <Store className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sb-brand" />
                          <span>
                            <span className="block font-bold">{dispatch.storeName}</span>
                            <span className="block text-sb-muted">{[dispatch.addressLine, dispatch.city, dispatch.pincode].filter(Boolean).join(', ')}</span>
                          </span>
                        </span>
                        <span className="shrink-0 text-sb-muted">
                          {dispatch.distanceKm} km · ~{dispatch.etaMinutes} min
                        </span>
                      </div>
                      <ul className="mt-1 space-y-0.5 pl-5 text-sb-muted">
                        {dispatch.items.map((it) => (
                          <li key={it.productId} className="truncate">
                            {it.quantity}× {cart.find((c) => c.product.id === it.productId)?.product.name ?? 'Item'}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                  {resolution.dispatches.length > 1 && (
                    <p className="text-xs text-sb-muted">The nearest shop did not have everything, so the rest comes from the next closest one.</p>
                  )}
                </div>
              </Panel>
            )}
          </aside>
        </form>
      </div>
    </div>
  );
}
