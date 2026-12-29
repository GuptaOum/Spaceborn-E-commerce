// k6 load test: shoppers browsing near a demo store. Run by `ops/spaceborn.sh loadtest` on CodeBuild,
// so the traffic comes from inside AWS and nothing heavy runs on a laptop.
//
// It ramps to PEAK_VUS virtual shoppers, holds, then ramps down. Each shopper opens the catalog, a
// filtered (uncached) catalog page and a product, with think time between, like a real visit.
// Text search is left out on purpose: every search calls Bedrock for an embedding, which costs money.
import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Trend } from 'k6/metrics';

const BASE = __ENV.BASE_URL;
const PEAK = Number(__ENV.PEAK_VUS || 300);
// Around the demo stores' delivery radius, so every request does the real geo query.
const SPOTS = [
  [26.4499, 80.3319],
  [12.9352, 77.6245],
  [13.0827, 80.2707],
  [18.5204, 73.8567],
];

const productTime = new Trend('product_page_ms', true);

export const options = {
  scenarios: {
    shoppers: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '2m', target: Math.round(PEAK / 3) },
        { duration: '3m', target: PEAK },
        { duration: '5m', target: PEAK },
        { duration: '1m', target: 0 },
      ],
      gracefulRampDown: '30s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<800', 'p(99)<2000'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const [lat, lng] = SPOTS[Math.floor(Math.random() * SPOTS.length)];
  const jitter = () => (Math.random() - 0.5) * 0.02;
  const at = `lat=${(lat + jitter()).toFixed(4)}&lng=${(lng + jitter()).toFixed(4)}`;
  const tags = (name) => ({ tags: { name }, headers: { 'X-Load-Test': __ENV.LOADTEST_PASS || '' } });

  let products = [];
  group('browse', () => {
    const res = http.get(`${BASE}/v1/catalog/products?${at}&limit=24`, tags('catalog'));
    check(res, { 'catalog 200': (r) => r.status === 200 });
    products = (res.json('products') || []).map((p) => p.id);
  });
  sleep(1 + Math.random() * 2);

  group('filter', () => {
    const max = [300, 800, 1500, 4000][Math.floor(Math.random() * 4)];
    const res = http.get(`${BASE}/v1/catalog/products?${at}&limit=24&maxPrice=${max}`, tags('catalog_filtered'));
    check(res, { 'filtered 200': (r) => r.status === 200 });
  });
  sleep(1 + Math.random() * 2);

  if (products.length) {
    group('product', () => {
      const id = products[Math.floor(Math.random() * products.length)];
      const res = http.get(`${BASE}/v1/catalog/products/${id}?${at}`, tags('product'));
      check(res, { 'product 200': (r) => r.status === 200 });
      productTime.add(res.timings.duration);
    });
  }
  sleep(2 + Math.random() * 3);
}
