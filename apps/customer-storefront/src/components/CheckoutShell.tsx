'use client';

import React from 'react';
import Link from 'next/link';
import { Check } from 'lucide-react';

/** Press feedback for every button in the checkout flow: a short scale on the transform only. */
export const press =
  'transition-[transform,background-color,color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97]';

export const fieldClass =
  'mt-1.5 w-full rounded-lg border border-sb-line/70 bg-white px-3 py-2.5 text-sm text-sb-ink outline-none transition-[border-color,box-shadow] duration-150 focus:border-sb-brand focus:ring-2 focus:ring-sb-brand/10';

export const primaryButton = `flex w-full items-center justify-center gap-2 rounded-xl bg-sb-brand px-4 py-3.5 text-sm font-bold text-white shadow-sm hover:bg-sb-brand-strong disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer ${press}`;

const STEPS = [
  { n: 1, label: 'Cart', href: '/cart' },
  { n: 2, label: 'Shipping & GSTIN', href: '/checkout' },
  { n: 3, label: 'Payment', href: null },
] as const;

/** One progress bar for the cart and checkout pages, so the three steps read as one flow. */
export function CheckoutSteps({ current }: { current: 1 | 2 | 3 }) {
  return (
    <nav aria-label="Checkout progress" className="mb-6 sm:mb-8">
      <ol className="mx-auto flex max-w-xl items-center">
        {STEPS.map((step, i) => {
          const done = step.n < current;
          const active = step.n === current;
          const badge = (
            <>
              <span
                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                  done || active ? 'bg-sb-brand text-white' : 'border border-sb-line bg-sb-card text-sb-muted'
                }`}
              >
                {done ? <Check className="h-3.5 w-3.5" strokeWidth={3} /> : step.n}
              </span>
              <span className={`hidden text-xs sm:inline ${active ? 'font-bold text-sb-ink' : done ? 'font-semibold text-sb-brand' : 'font-semibold text-sb-muted'}`}>
                {step.label}
              </span>
            </>
          );
          return (
            <React.Fragment key={step.n}>
              <li className="flex items-center gap-2" aria-current={active ? 'step' : undefined}>
                {done && step.href ? (
                  <Link href={step.href} className="flex items-center gap-2 rounded-full hover:opacity-80">
                    {badge}
                  </Link>
                ) : (
                  badge
                )}
              </li>
              {i < STEPS.length - 1 && (
                <li aria-hidden className={`mx-3 h-0.5 flex-1 rounded-full ${step.n < current ? 'bg-sb-brand' : 'bg-sb-line/60'}`} />
              )}
            </React.Fragment>
          );
        })}
      </ol>
      <p className="mt-2 text-center text-xs font-semibold text-sb-ink sm:hidden">{STEPS[current - 1].label}</p>
    </nav>
  );
}

/** The card every checkout section sits in. A step number ties a section to the progress bar. */
export function Panel({
  title,
  step,
  action,
  children,
  flush = false,
}: {
  title?: React.ReactNode;
  step?: number;
  action?: React.ReactNode;
  children: React.ReactNode;
  flush?: boolean;
}) {
  return (
    <section className="overflow-hidden rounded-2xl border border-sb-line/60 bg-sb-card shadow-sm">
      {title && (
        <header className="flex items-center justify-between gap-3 border-b border-sb-line/40 px-4 py-3.5 sm:px-5">
          <h2 className="flex items-center gap-2.5 text-base font-bold text-sb-ink">
            {step && (
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-sb-brand-soft text-xs font-bold text-sb-brand ring-1 ring-sb-brand/20">
                {step}
              </span>
            )}
            {title}
          </h2>
          {action}
        </header>
      )}
      <div className={flush ? '' : 'p-4 sm:p-5'}>{children}</div>
    </section>
  );
}

export function SummaryRow({ label, value, tone }: { label: React.ReactNode; value: React.ReactNode; tone?: 'good' }) {
  return (
    <div className="flex justify-between gap-3 text-sm text-sb-muted">
      <span>{label}</span>
      <span className={`tabular-nums ${tone === 'good' ? 'font-semibold text-sb-brand' : 'text-sb-ink'}`}>{value}</span>
    </div>
  );
}

export function SummaryTotal({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between border-t border-sb-line/40 pt-3">
      <span className="text-sm font-bold text-sb-ink">{label}</span>
      <span className="text-xl font-black tabular-nums text-sb-ink">{value}</span>
    </div>
  );
}

export const rupees = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
