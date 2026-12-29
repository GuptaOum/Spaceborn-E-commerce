-- Migration 027: indexes for two lookups that would otherwise read whole tables as they grow.

-- Units sold per product (Seller Hub and admin inventory). The unique key leads with order_id.
create index if not exists order_items_product_idx on order_items (product_id);

-- The sweep that cancels orders a shop has not accepted in time runs every few seconds.
create index if not exists orders_unaccepted_idx on orders (placed_at) where status = 'placed';
