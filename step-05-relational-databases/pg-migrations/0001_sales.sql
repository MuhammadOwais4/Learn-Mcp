-- 0001: the sales schema.
--
-- Applied by `npm run pg:migrate`, which runs this whole file in one
-- transaction: so no BEGIN/COMMIT here. Never edit this file once it has been
-- applied to a branch; add 0002_... instead.

-- Who buys. One row per customer.
CREATE TABLE customers (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  email      text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- What we sell. One row per product; sku is the code printed on the label.
CREATE TABLE products (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sku         text NOT NULL UNIQUE CHECK (length(sku) BETWEEN 1 AND 50),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  price_cents integer NOT NULL CHECK (price_cents >= 0), -- money in whole cents, never float
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- One sale. Its lines are in order_items. Orders are voided, never deleted.
CREATE TABLE orders (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customers (id),
  status      text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'void')),
  ordered_at  timestamptz NOT NULL DEFAULT now(),
  -- Better Auth user id of whoever recorded the sale. Users live in D1, a
  -- different database, so this cannot be a foreign key.
  created_by  text NOT NULL
);

-- The lines of an order: which product, how many, at what price.
CREATE TABLE order_items (
  order_id         integer NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  line_no          smallint NOT NULL CHECK (line_no > 0),
  product_id       integer NOT NULL REFERENCES products (id),
  quantity         integer NOT NULL CHECK (quantity > 0),
  -- The price at the moment of sale; products.price_cents may change later.
  unit_price_cents integer NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (order_id, line_no)
);

-- Newest-first lists and date ranges of orders.
CREATE INDEX orders_ordered_at_idx ON orders (ordered_at DESC, id DESC);
-- "Orders of this customer".
CREATE INDEX orders_customer_id_idx ON orders (customer_id);
-- "Sales of this product". (order_id is already covered by the primary key.)
CREATE INDEX order_items_product_id_idx ON order_items (product_id);
