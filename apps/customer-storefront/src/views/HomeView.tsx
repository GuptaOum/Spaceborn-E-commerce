'use client';

import React from 'react';
import type { HomeSection } from '@spaceborn/web-core/storefront';
import { Product, AppView } from '../types';
import { ProductCard } from '../components/ProductCard';
import { HeroSlider } from '../components/HeroSlider';
import { CategoryIcon } from '../components/CategoryIcon';
import { useStorefront } from '../context/StorefrontConfig';
import { ArrowRight, ChevronRight, Cable, Package } from 'lucide-react';

interface HomeViewProps {
  products: Product[];
  onSelectProduct: (product: Product) => void;
  onAddToCart: (product: Product, quantity?: number) => void;
  onQuickView: (product: Product) => void;
  onSelectCategory: (category: string) => void;
  onNavigate: (view: AppView) => void;
  cart: { product: Product; quantity: number }[];
  /** Personal rails shown right after the hero (signed-in shoppers only). */
  personal?: React.ReactNode;
}

// Tile colours cycle by position so any set of categories reads as a varied, tidy grid.
const TILE_COLOURS = [
  { color: '#0369a1', bg: '#E0F2FE' },
  { color: '#047857', bg: '#ECFDF5' },
  { color: '#b45309', bg: '#FEF3C7' },
  { color: '#b91c1c', bg: '#FEE2E2' },
  { color: '#6d28d9', bg: '#EDE9FE' },
  { color: '#c2410c', bg: '#FFEDD5' },
  { color: '#be185d', bg: '#FCE7F3' },
  { color: '#0f766e', bg: '#CCFBF1' },
];

// Sections sit straight on the page, separated by space rather than boxes.
const SECTION = 'pt-2 sm:pt-4';
const LINK =
  'group/link inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-sm font-semibold text-sb-ink ring-1 ring-sb-line hover:bg-sb-card hover:ring-sb-ink/20 cursor-pointer transition-[background-color,box-shadow] duration-150';
const TILE =
  'group flex flex-col items-center gap-1.5 rounded-2xl bg-sb-card px-1 py-2.5 text-center sm:gap-2 sm:p-3 ring-1 ring-sb-line/70 cursor-pointer transition-[box-shadow,transform] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] hover:-translate-y-0.5 hover:shadow-[0_8px_24px_-14px_rgba(28,25,23,0.3)] active:scale-[0.97]';

export const HomeView: React.FC<HomeViewProps> = ({
  products,
  onSelectProduct,
  onAddToCart,
  onQuickView,
  onSelectCategory,
  onNavigate,
  cart,
  personal,
}) => {
  const { settings, categories, inCategory } = useStorefront();
  const sections = settings?.home.sections.filter((s) => s.visible) ?? [];

  const productGrid = (list: Product[]) => (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4 xl:grid-cols-5">
      {list.map((product) => (
        <ProductCard
          key={product.id}
          product={product}
          onSelect={onSelectProduct}
          onAddToCart={onAddToCart}
          onQuickView={onQuickView}
          cartQuantity={cart.find((item) => item.product.id === product.id)?.quantity || 0}
        />
      ))}
    </div>
  );

  const sectionHeader = (section: HomeSection, linkLabel: string, onClick: () => void) => (
    <div className="mb-4 flex items-end justify-between gap-4 sm:mb-5">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-sb-ink sm:text-2xl">{section.title}</h2>
        {section.subtitle && <p className="mt-1 text-sm text-sb-muted">{section.subtitle}</p>}
      </div>
      <button onClick={onClick} className={LINK}>
        <span>{linkLabel}</span>
        <ArrowRight className="h-4 w-4 transition-transform duration-150 group-hover/link:translate-x-0.5" />
      </button>
    </div>
  );

  const renderSection = (section: HomeSection) => {
    if (section.type === 'categories') {
      return (
        <section key={section.id} className={SECTION}>
          <div className="mb-4 flex items-end justify-between gap-4 sm:mb-5">
            <h2 className="text-xl font-bold tracking-tight text-sb-ink sm:text-2xl">{section.title || 'Shop by category'}</h2>
            <button onClick={() => onNavigate('catalog')} className={LINK}>
              <span>View all</span>
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-4 gap-2 sm:gap-3 md:grid-cols-6">
            {categories.map((cat, index) => {
              const tile = TILE_COLOURS[index % TILE_COLOURS.length]!;
              return (
                <button
                  type="button"
                  key={cat.id}
                  onClick={() => onSelectCategory(cat.name)}
                  className={TILE}
                >
                  <div
                    style={{ backgroundColor: tile.bg }}
                    className="flex h-10 w-10 items-center justify-center rounded-xl sm:h-14 sm:w-14"
                  >
                    <CategoryIcon icon={cat.icon} className="w-5 h-5 sm:w-6 sm:h-6" style={{ color: tile.color }} />
                  </div>
                  <span className="line-clamp-2 text-[11px] font-medium leading-tight text-sb-ink sm:text-[13px]">
                    {cat.name}
                  </span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => onNavigate('catalog')}
              className={TILE}
            >
              <div className="bg-[#FCE7F3] flex h-10 w-10 items-center justify-center rounded-xl sm:h-14 sm:w-14">
                <Package className="w-5 h-5 sm:w-6 sm:h-6 text-[#be185d]" />
              </div>
              <span className="line-clamp-2 text-[11px] font-medium leading-tight text-sb-ink sm:text-[13px]">All Items</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('fabrication')}
              className={TILE}
            >
              <div className="bg-sb-ink flex h-10 w-10 items-center justify-center rounded-xl sm:h-14 sm:w-14">
                <Cable className="w-5 h-5 sm:w-6 sm:h-6 text-[#f8cb46]" />
              </div>
              <span className="line-clamp-1 text-[11px] font-medium leading-tight text-sb-ink sm:text-[13px]">Print request</span>
            </button>
          </div>
        </section>
      );
    }

    if (section.type === 'trending') {
      const trending = products.slice(0, 16);
      if (trending.length === 0) return null;
      return (
        <section key={section.id} className={SECTION}>
          {sectionHeader({ ...section, title: section.title || 'Trending Electronics' }, 'See all', () => onNavigate('catalog'))}
          {productGrid(trending)}
        </section>
      );
    }

    const category = categories.find((c) => c.id === section.categoryId);
    if (!category) return null;
    const rail = products.filter((p) => inCategory(p, category.id)).slice(0, 8);
    if (rail.length === 0) return null;
    return (
      <section key={section.id} className={SECTION}>
        {sectionHeader({ ...section, title: section.title || category.name }, 'View all', () => onSelectCategory(category.name))}
        {productGrid(rail)}
      </section>
    );
  };

  return (
    <div className="min-h-screen bg-sb-canvas text-sb-ink pb-24">
      <main className="mx-auto max-w-7xl space-y-8 px-3 pt-3 sm:space-y-12 sm:px-4 sm:pt-6">
        <HeroSlider onNavigate={onNavigate} onSelectCategory={onSelectCategory} />
        {personal}
        {sections.map(renderSection)}
      </main>
    </div>
  );
};
