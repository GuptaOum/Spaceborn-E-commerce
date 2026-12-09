# Customer Storefront

Next.js app where customers browse the city-scoped catalog, check out with Razorpay, track deliveries and upload CAD files for fabrication jobs. It talks to the API in `services/api`.

## Run locally

Prerequisites: Node.js 22 and the API running on port 4000 (`npm run dev:api` from the repo root).

1. Install dependencies from the repo root: `npm ci`
2. Copy `.env.example` to `.env.local` and fill in the Firebase web config. `API_ORIGIN` points at the API.
3. Start the app from the repo root: `npm run dev:storefront` (serves http://localhost:3000)
