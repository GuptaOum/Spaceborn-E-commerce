# Pre-demo checklist

Run this once before an interview or a college review, then tear the stack down again. Budget about an hour
and a half: the site is usable about 15-18 minutes into `up`, and Kafka joins at about 30. Every command is `ops/spaceborn.sh <command>`.

## Bring it up

1. `up` (or `up --demo` for a cheaper practice run, `up --full` for Multi-AZ): creates the stack, deploys the current `main`, loads the catalog and the demo order history. Start the click-through once it prints the storefront URL; wait for "Everything is up" before the live-alert, rider and trending steps.
2. `test`: runs every API test on CodeBuild, database integration tests included. All must pass.
3. Open the storefront and sign in once with the account you will demo with (this creates its user row).
4. `demo-orders you@example.com`: gives that account its own order history, so its shelves are personal.
5. `grant-admin you@example.com` if you will also show the admin panel.
6. `demo-check`: probes the live stack and prints the list below.
7. `loadtest`: about 11 minutes of simulated shoppers. Keep the dashboard (`terraform output dashboard_url`) open: note the p95 latency and how many API tasks it scaled to, and screenshot it.

## Click through

Shopper (storefront, signed in, delivery location set to Kanpur):

- [ ] Home page shows the banner, categories, and the **Buy again** and **Recommended for you** shelves.
- [ ] Recommendation cards carry a reason chip; the shelves scroll sideways (arrows on desktop, swipe on a phone).
- [ ] Add an item from a shelf: the button turns into a stepper; + and − change the quantity by one.
- [ ] Cart page shows **You might have missed**, and it changes after adding a different item.
- [ ] Cart sync: add an item on a phone, then open the shop on a laptop with the same account: the item is there. Change it on the laptop, go back to the phone tab: it updates. Sign out: the cart empties there, and comes back after signing in.
- [ ] Search finds a product by name, and by meaning (for example "distance sensor") once the account has Bedrock quota for Titan embeddings.
- [ ] Checkout places an order with simulated payment; the order page shows its status.

Seller (Seller Hub at vendor.<domain>, a demo store account):

- [ ] The new order appears; move it through accepted, packing and out for delivery.
- [ ] Live rider location shows on the customer's order page.
- [ ] The handover code is emailed to the customer; entering it marks the order delivered.

Admin (`tunnel admin`, then http://localhost:8080):

- [ ] Insights show the order funnel and copilot usage.
- [ ] Approving a product submission works; `/v1/admin` is refused on the public site.

Ops:

- [ ] `status` shows every service at its desired count and the database available.
- [ ] Seller Hub open on one screen, the storefront on another: pay for an order and watch the "New order!" toast arrive in Seller Hub within a second or two (pill reads "Live order alerts").
- [ ] Mark an order out for delivery and share the rider's location from Seller Hub: the customer's map moves (rider-locations topic, rider-tracking group).
- [ ] Open a few products, then refresh the home page: "Trending near you" appears for that area.
- [ ] Dashboard after the load test: requests, p95 latency and the API task count rising, then falling. Screenshot each of the five tiers (ALB, Fargate, data, Kafka, NAT) and the alarm strip for the report.
- [ ] Pick one order's `requestId` from the API logs and find the same id in the worker and consumer logs.
- [ ] Screenshots or a short screen recording of each part above, saved before teardown.

## Tear it down

- `destroy` when you are done. The ECR images and the state bucket stay, so the next `up` is quicker.
