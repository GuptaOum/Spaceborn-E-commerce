'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '@spaceborn/web-core/api';
import { useAuth } from '@spaceborn/web-core/auth';
import { useDraft } from '@spaceborn/web-core/use-draft';
import type { CatalogOffer, GeoPoint, NearbyStore } from '@spaceborn/web-core/types';
import type { CartItem, GstDetails, Product, UserProfile } from '../types';
import { INITIAL_PRODUCTS } from '../data/products';
export interface DeliveryLocation {
  label: string;
  area: string;
  pincode: string;
  latitude: number;
  longitude: number;
}

export const LOCATION_PRESETS: DeliveryLocation[] = [
  { label: 'Kanpur', area: 'Kanpur', pincode: '208001', latitude: 26.467, longitude: 80.346 },
  { label: 'Bengaluru', area: 'Bengaluru', pincode: '560034', latitude: 12.9279, longitude: 77.6271 },
  { label: 'Chennai', area: 'Chennai', pincode: '600001', latitude: 13.095, longitude: 80.285 },
  { label: 'Pune', area: 'Pune', pincode: '411005', latitude: 18.5308, longitude: 73.8475 },
];

export type CatalogStatus = 'loading' | 'ready' | 'unserviceable' | 'error';
export type SearchStatus = 'idle' | 'loading' | 'ready' | 'error';

const SEARCH_DEBOUNCE_MS = 300;

/** What the customer sees about their delivery area. Individual vendors are chosen by the server. */
export interface ServiceArea {
  nearbyStores: number;
  /** Fastest ETA among nearby stores, for the header badge. */
  etaMinutes: number | null;
  nearest: NearbyStore | null;
}

interface StoreContextType {
  products: Product[];
  selectedCategory: string;
  setSelectedCategory: (cat: string) => void;
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  /** Ranked server results for `searchQuery` near the delivery location; null while not searching or on error. */
  searchResults: Product[] | null;
  searchStatus: SearchStatus;
  selectedProduct: Product | null;
  setSelectedProduct: (product: Product | null) => void;
  quickViewProduct: Product | null;
  setQuickViewProduct: (product: Product | null) => void;

  location: DeliveryLocation;
  setLocation: (location: DeliveryLocation) => void;
  locateMe: () => Promise<void>;
  locateByPincode: (pincode: string) => Promise<void>;
  searchPlaces: (query: string) => Promise<DeliveryLocation[]>;
  serviceArea: ServiceArea;
  catalogStatus: CatalogStatus;
  catalogError: string | null;
  refreshCatalog: () => Promise<void>;
  /** The nearby catalog arrives a page at a time; more pages exist when this is true. */
  catalogHasMore: boolean;
  catalogLoadingMore: boolean;
  loadMoreProducts: () => Promise<void>;

  cart: CartItem[];
  isCartDrawerOpen: boolean;
  openCart: () => void;
  closeCart: () => void;
  addToCart: (product: Product, quantity?: number) => void;
  cartNotice: string | null;
  clearCartNotice: () => void;
  updateQuantity: (productId: string, quantity: number) => void;
  removeFromCart: (productId: string) => void;
  clearCart: () => void;

  authLoading: boolean;
  currentUser: UserProfile | null;
  setCurrentUser: (user: UserProfile) => void;
  logoutUser: () => void;
  gstDetails: GstDetails;
  setGstDetails: (details: GstDetails) => void;

  wishlist: Product[];
  addToWishlist: (product: Product) => void;
  removeFromWishlist: (productId: string) => void;
  compareList: Product[];
  addToCompare: (product: Product) => void;
  removeFromCompare: (productId: string) => void;
  clearCompare: () => void;
}

const StoreContext = createContext<StoreContextType | undefined>(undefined);

const PLACEHOLDER_IMAGE = '/spaceborn-logo.svg';
const MAX_PER_LINE = 50;
const CATALOG_PAGE = 100;

const KEYS = {
  cart: 'spaceborn_cart_v3',
  location: 'spaceborn_location_v2',
  wishlist: 'spaceborn_wishlist',
  profile: (uid: string) => `spaceborn_profile_${uid}`,
  /** Who the cart and wishlist on this browser belong to. */
  owner: 'spaceborn_owner',
};

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function toProduct(p: CatalogOffer): Product {
  const seed = INITIAL_PRODUCTS.find((item) => item.id === p.id || item.sku === p.sku);
  return {
    id: p.id,
    name: p.name,
    sku: p.sku,
    categoryId: p.categoryId,
    category: p.categoryName || seed?.category || 'Electronics',
    subCategory: seed?.subCategory || '',
    price: p.price,
    originalPrice: p.mrp > p.price ? p.mrp : seed?.originalPrice,
    hsn: seed?.hsn || '85423100',
    gstRate: p.gstRate || 18,
    stock: p.nearbyStock ?? p.stock,
    rating: 0,
    reviewsCount: 0,
    image: p.imageUrl ?? seed?.image ?? PLACEHOLDER_IMAGE,
    gallery: seed?.gallery && seed.gallery.length > 0 ? seed.gallery : p.imageUrl ? [p.imageUrl] : [PLACEHOLDER_IMAGE],
    description: p.description || seed?.description || '',
    features: seed?.features ?? [],
    brand: p.brand ?? seed?.brand ?? '',
    voltage: seed?.voltage,
    rpm: seed?.rpm,
    shaftType: seed?.shaftType,
    encoder: seed?.encoder,
    packageIncludes: (seed?.packageIncludes && seed.packageIncludes.length > 0) ? seed.packageIncludes : [`1 x ${p.name}`],
    tierPricing: undefined,
    specifications: {
      ...(seed?.specifications || {}),
      ...(p.specs || {}),
      'GST Rate': `${p.gstRate || 18}%`,
      'HSN Code': seed?.hsn || '85423100',
    },
    pinout: seed?.pinout,
    datasheetUrl: seed?.datasheetUrl,
    cadModelUrl: seed?.cadModelUrl,
    deliveryMins: p.etaMinutes || 10,
    isChoice: p.badges ? p.badges.includes('our_pick') : (p.isChoice ?? seed?.isChoice ?? false),
    badges: p.badges && p.badges.length > 0 ? p.badges : (seed?.badges ?? (seed?.isChoice ? ['our_pick'] : [])),
    storeDistanceKm: p.distanceKm,
    storeCount: p.storeCount,
    nearestStock: p.stock,
    packSize: seed?.packSize || '1 Unit',
  };
}

const EMPTY_GST: GstDetails = { enabled: false, gstin: '', legalName: '', stateCode: '', verified: false };
const EMPTY_AREA: ServiceArea = { nearbyStores: 0, etaMinutes: null, nearest: null };

interface StoredCart {
  items: CartItem[];
}

export const StoreProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const auth = useAuth();

  const [location, setLocationState] = useState<DeliveryLocation>(LOCATION_PRESETS[0]);
  const [serviceArea, setServiceArea] = useState<ServiceArea>(EMPTY_AREA);
  const [products, setProducts] = useState<Product[]>([]);
  const [catalogStatus, setCatalogStatus] = useState<CatalogStatus>('loading');
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const [selectedCategory, setSelectedCategory] = useDraft('store:category', 'All Categories');
  const [searchQuery, setSearchQuery] = useDraft('store:search', '');

  const handleSetSearchQuery = useCallback((query: string) => {
    setSearchQuery(query);
    // Real-world quick commerce UX: searching must search across entire catalog by default,
    // not remain locked into a previously selected category (e.g. "motors").
    if (query.trim().length > 0 && selectedCategory !== 'All Categories') {
      setSelectedCategory('All Categories');
    }
  }, [selectedCategory]);

  const [searchResults, setSearchResults] = useState<Product[] | null>(null);
  const [searchStatus, setSearchStatus] = useState<SearchStatus>('idle');
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);
  const [quickViewProduct, setQuickViewProduct] = useState<Product | null>(null);

  const [cart, setCart] = useState<StoredCart>({ items: [] });
  const [isCartDrawerOpen, setIsCartDrawerOpen] = useState(false);
  const [cartNotice, setCartNotice] = useState<string | null>(null);

  const [profileOverrides, setProfileOverrides] = useState<Partial<UserProfile>>({});
  const [gstDetails, setGstDetails] = useDraft<GstDetails>('store:gst', EMPTY_GST);

  const [wishlist, setWishlist] = useState<Product[]>([]);
  const [compareList, setCompareList] = useDraft<Product[]>('store:compare', []);

  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const savedLocation = readJson<DeliveryLocation>(KEYS.location);
    if (savedLocation) {
      const preset = LOCATION_PRESETS.find(
        (item) => item.label === savedLocation.label && item.pincode === savedLocation.pincode,
      );
      setLocationState(preset ?? savedLocation);
    }
    const savedCart = readJson<StoredCart>(KEYS.cart);
    if (savedCart?.items) setCart(savedCart);
    const savedWishlist = readJson<Product[]>(KEYS.wishlist);
    if (savedWishlist) setWishlist(savedWishlist);
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (hydrated) localStorage.setItem(KEYS.cart, JSON.stringify(cart));
  }, [cart, hydrated]);

  // On a shared computer the next person must not see the last one's cart, wishlist or GST details.
  const forgetPersonalData = useCallback(() => {
    setCart({ items: [] });
    setWishlist([]);
    setGstDetails(EMPTY_GST);
    setCompareList([]);
    try {
      localStorage.removeItem(KEYS.cart);
      localStorage.removeItem(KEYS.wishlist);
      localStorage.removeItem(KEYS.owner);
      sessionStorage.clear();
    } catch {
      // Storage blocked: the in-memory state above is already cleared.
    }
  }, [setGstDetails, setCompareList]);

  useEffect(() => {
    if (!auth.user) {
      setProfileOverrides({});
      return;
    }
    setProfileOverrides(readJson<Partial<UserProfile>>(KEYS.profile(auth.user.uid)) ?? {});
    // A guest cart carries over when its owner signs in; another account's leftovers do not.
    const owner = localStorage.getItem(KEYS.owner);
    if (owner && owner !== auth.user.uid) forgetPersonalData();
    localStorage.setItem(KEYS.owner, auth.user.uid);
  }, [auth.user?.uid, forgetPersonalData]);

  const [catalogHasMore, setCatalogHasMore] = useState(false);
  const [catalogLoadingMore, setCatalogLoadingMore] = useState(false);

  const loadCatalog = useCallback(async (loc: DeliveryLocation) => {
    setCatalogStatus('loading');
    setCatalogError(null);
    setCatalogHasMore(false);
    try {
      const at = `lat=${loc.latitude}&lng=${loc.longitude}`;
      const [nearby, catalog] = await Promise.all([
        api<{ stores: NearbyStore[] }>(`/stores/nearby?${at}`),
        api<{ products: CatalogOffer[]; nearbyStores: number; serviceable: boolean }>(`/catalog/products?${at}&limit=${CATALOG_PAGE}`),
      ]);
      setCatalogHasMore(catalog.products.length === CATALOG_PAGE);
      const nearest = nearby.stores[0] ?? null;
      setServiceArea({ nearbyStores: catalog.nearbyStores, etaMinutes: nearest?.etaMinutes ?? null, nearest });
      if (!catalog.serviceable) {
        setProducts([]);
        setCatalogStatus('unserviceable');
        return;
      }
      setProducts(catalog.products.map(toProduct));
      setCatalogStatus('ready');
    } catch (err) {
      setCatalogError((err as Error).message);
      setCatalogStatus('error');
      setProducts([]);
    }
  }, []);

  useEffect(() => {
    if (hydrated) void loadCatalog(location);
  }, [location, loadCatalog, hydrated]);

  const loadMoreProducts = async () => {
    setCatalogLoadingMore(true);
    try {
      const at = `lat=${location.latitude}&lng=${location.longitude}`;
      const page = await api<{ products: CatalogOffer[] }>(`/catalog/products?${at}&limit=${CATALOG_PAGE}&offset=${products.length}`);
      setCatalogHasMore(page.products.length === CATALOG_PAGE);
      setProducts((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        return [...prev, ...page.products.filter((p) => !seen.has(p.id)).map(toProduct)];
      });
    } catch (err) {
      setCatalogError((err as Error).message);
    } finally {
      setCatalogLoadingMore(false);
    }
  };

  // The server ranks by keywords and meaning, and only returns what nearby stores stock.
  useEffect(() => {
    const q = searchQuery.trim();
    if (!hydrated || q.length < 2 || catalogStatus !== 'ready') {
      setSearchResults(null);
      setSearchStatus('idle');
      return;
    }
    let cancelled = false;
    setSearchStatus('loading');
    const timer = setTimeout(async () => {
      try {
        const at = `lat=${location.latitude}&lng=${location.longitude}`;
        const res = await api<{ products: CatalogOffer[] }>(`/catalog/products?${at}&q=${encodeURIComponent(q)}&limit=60`);
        if (cancelled) return;
        setSearchResults(res.products.map(toProduct));
        setSearchStatus('ready');
      } catch {
        if (cancelled) return;
        setSearchResults(null);
        setSearchStatus('error');
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery, location, catalogStatus, hydrated]);

  const setLocation = (loc: DeliveryLocation) => {
    localStorage.setItem(KEYS.location, JSON.stringify(loc));
    setLocationState(loc);
  };

  const locateMe = () =>
    new Promise<void>((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error('Location is not supported on this device.'));
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setLocation({
            label: 'Current location',
            area: 'Near you',
            pincode: '',
            latitude: Number(pos.coords.latitude.toFixed(6)),
            longitude: Number(pos.coords.longitude.toFixed(6)),
          });
          resolve();
        },
        () => reject(new Error('Location permission was denied.')),
        { timeout: 10_000 },
      );
    });

  const locateByPincode = async (pincode: string) => {
    const { location: found } = await api<{ location: GeoPoint }>(`/geo/pincode/${pincode.trim()}`);
    setLocation(found);
  };

  const searchPlaces = async (query: string) => {
    const { results } = await api<{ results: GeoPoint[] }>(`/geo/search?q=${encodeURIComponent(query.trim())}`);
    return results;
  };

  // Prices shown in the cart are refreshed from the live catalog; the server re-prices at checkout anyway.
  const cartItems = useMemo(
    () =>
      cart.items.map((item) => {
        const live = products.find((p) => p.id === item.product.id);
        return live ? { ...item, product: live, unitPrice: live.price } : item;
      }),
    [cart.items, products],
  );

  // The cart is a list of products, not a store's basket: the server picks the vendor at checkout.
  const addToCart = (product: Product, quantity = 1) => {
    const limit = Math.min(Math.max(product.stock, 0), MAX_PER_LINE);
    setCart((prev) => {
      const existing = prev.items.find((i) => i.product.id === product.id);
      const wanted = (existing?.quantity ?? 0) + quantity;
      const nextQty = Math.min(limit, wanted);
      if (nextQty < wanted) {
        setCartNotice(
          limit <= 0
            ? `${product.name} is out of stock near you.`
            : `Only ${nextQty} of ${product.name} can go in one order (limit ${limit}).`,
        );
      }
      const next = existing
        ? prev.items.map((i) => (i.product.id === product.id ? { ...i, quantity: nextQty } : i))
        : [...prev.items, { product, quantity: nextQty, unitPrice: product.price }];
      return { items: next.filter((i) => i.quantity > 0) };
    });
    setIsCartDrawerOpen(true);
  };

  const updateQuantity = (productId: string, quantity: number) =>
    setCart((prev) => ({
      ...prev,
      items:
        quantity <= 0
          ? prev.items.filter((i) => i.product.id !== productId)
          : prev.items.map((i) =>
              i.product.id === productId ? { ...i, quantity: Math.min(quantity, MAX_PER_LINE, i.product.stock || MAX_PER_LINE) } : i,
            ),
    }));

  const removeFromCart = (productId: string) =>
    setCart((prev) => ({ ...prev, items: prev.items.filter((i) => i.product.id !== productId) }));

  const clearCart = () => setCart((prev) => ({ ...prev, items: [] }));

  const currentUser = useMemo<UserProfile | null>(() => {
    if (!auth.user) return null;
    return {
      id: auth.user.uid,
      role: auth.user.role,
      fullName: auth.user.name || auth.user.email?.split('@')[0] || 'Spaceborn user',
      email: auth.user.email ?? '',
      phone: '',
      accountType: 'individual',
      addresses: [],
      joinedDate: '',
      ...profileOverrides,
    };
  }, [auth.user, profileOverrides]);

  const setCurrentUser = (updated: UserProfile) => {
    if (!auth.user) return;
    const { id: _id, role: _role, email: _email, ...editable } = updated;
    localStorage.setItem(KEYS.profile(auth.user.uid), JSON.stringify(editable));
    setProfileOverrides(editable);
    if (updated.fullName || updated.phone) {
      void api('/me', {
        method: 'PATCH',
        body: {
          fullName: updated.fullName || undefined,
          phone: /^[6-9]\d{9}$/.test(updated.phone.replace(/\D/g, '').slice(-10)) ? updated.phone.replace(/\D/g, '').slice(-10) : undefined,
        },
      }).catch(() => undefined);
    }
  };

  const persistWishlist = (next: Product[]) => {
    localStorage.setItem(KEYS.wishlist, JSON.stringify(next));
    return next;
  };

  const value: StoreContextType = {
    products,
    selectedCategory,
    setSelectedCategory,
    searchQuery,
    setSearchQuery: handleSetSearchQuery,
    searchResults,
    searchStatus,
    selectedProduct,
    setSelectedProduct,
    quickViewProduct,
    setQuickViewProduct,
    location,
    setLocation,
    locateMe,
    locateByPincode,
    searchPlaces,
    serviceArea,
    catalogStatus,
    catalogError,
    refreshCatalog: () => loadCatalog(location),
    catalogHasMore,
    catalogLoadingMore,
    loadMoreProducts,
    cart: cartItems,
    isCartDrawerOpen,
    openCart: () => setIsCartDrawerOpen(true),
    closeCart: () => setIsCartDrawerOpen(false),
    addToCart,
    cartNotice,
    clearCartNotice: () => setCartNotice(null),
    updateQuantity,
    removeFromCart,
    clearCart,
    authLoading: auth.loading,
    currentUser,
    setCurrentUser,
    logoutUser: () => {
      forgetPersonalData();
      try {
        // Saved profile edits (name, phone, addresses) and the delivery point, which is often a home
        // address. The next visitor picks their own location again.
        localStorage.removeItem(KEYS.location);
        for (const key of Object.keys(localStorage)) if (key.startsWith(KEYS.profile(''))) localStorage.removeItem(key);
      } catch {
        // Storage blocked: nothing was saved there either.
      }
      void auth.signOut();
    },
    gstDetails,
    setGstDetails,
    wishlist,
    addToWishlist: (product) =>
      setWishlist((prev) => (prev.some((p) => p.id === product.id) ? prev : persistWishlist([...prev, product]))),
    removeFromWishlist: (productId) => setWishlist((prev) => persistWishlist(prev.filter((p) => p.id !== productId))),
    compareList,
    addToCompare: (product) => setCompareList((prev) => (prev.some((p) => p.id === product.id) ? prev : [...prev, product])),
    removeFromCompare: (productId) => setCompareList((prev) => prev.filter((p) => p.id !== productId)),
    clearCompare: () => setCompareList([]),
  };

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
};

export const useStore = () => {
  const context = useContext(StoreContext);
  if (!context) throw new Error('useStore must be used within a StoreProvider');
  return context;
};
