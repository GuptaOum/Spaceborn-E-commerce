import { beforeAll, describe, expect, it } from 'vitest';
import { scanRoutes, type RouteInfo } from './routes-scan.js';

// Routes anyone may call without signing in. Adding a route here is a decision, made in review:
// every other route must run requireAuth, requireAdmin or requireOwner before its handler.
const PUBLIC = new Set([
  'ai POST /ai/chat', // optional sign-in; rate limited
  'catalog GET /categories',
  'catalog GET /storefront',
  'catalog GET /catalog/products',
  'catalog GET /catalog/trending', // anonymous counts per area, no personal data
  'catalog GET /catalog/products/:productId/image',
  'catalog GET /catalog/products/:productId',
  'catalog GET /catalog/products/:productId/reviews',
  'catalog POST /catalog/resolve',
  'catalog GET /stores/nearby',
  'fabrication GET /services/nearby',
  'fabrication GET /services/:id',
  'geo GET /geo/pincode/:pin',
  'geo GET /geo/search',
  'payments POST /webhooks/razorpay', // authenticated by the Razorpay signature, not a user
]);

let routes: RouteInfo[] = [];

beforeAll(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    FIREBASE_PROJECT_ID: 'spaceborn-test',
    DB_HOST: '127.0.0.1',
    DB_NAME: 'unused',
    DB_USER: 'unused',
    DB_PASSWORD: 'unused',
    DB_SSL: 'disable',
    LOG_LEVEL: 'silent',
    RAZORPAY_KEY_ID: '',
    RAZORPAY_KEY_SECRET: '',
  });
  const routers = {
    admin: (await import('../src/routes/admin.js')).adminRouter,
    ai: (await import('../src/routes/ai.js')).aiRouter,
    catalog: (await import('../src/routes/catalog.js')).catalogRouter,
    fabrication: (await import('../src/routes/fabrication.js')).fabricationRouter,
    geo: (await import('../src/routes/geo.js')).geoRouter,
    me: (await import('../src/routes/me.js')).meRouter,
    orders: (await import('../src/routes/orders.js')).ordersRouter,
    payments: (await import('../src/routes/payments.js')).paymentsRouter,
    vendor: (await import('../src/routes/vendor.js')).vendorRouter,
    'storefront-admin': (await import('../src/routes/storefront-admin.js')).storefrontAdminRouter,
  };
  routes = Object.entries(routers).flatMap(([label, router]) => scanRoutes(router, label));
}, 120_000);

describe('route guards', () => {
  it('finds the routes it is checking', () => {
    expect(routes.length).toBeGreaterThan(100);
  });

  it('runs an auth guard on every route that is not listed as public', () => {
    const open = routes.filter((r) => !r.guarded && !PUBLIC.has(r.key)).map((r) => r.key);
    expect(open, 'These routes have no requireAuth / requireAdmin / requireOwner. Guard them or add them to PUBLIC.').toEqual([]);
  });

  it('lists no public route that no longer exists', () => {
    const keys = new Set(routes.map((r) => r.key));
    expect([...PUBLIC].filter((k) => !keys.has(k))).toEqual([]);
  });

  it('keeps admin routes behind requireAdmin', () => {
    const loose = routes.filter((r) => r.key.startsWith('admin ') && !r.chain.includes('requireAdmin')).map((r) => r.key);
    expect(loose).toEqual([]);
  });
});
