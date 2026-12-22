import type { ClientBase } from "pg";

/**
 * Every SQL statement for the sales data (schema: pg-migrations/0001_sales.sql).
 *
 * Each function takes the connection as its first argument instead of opening
 * one, so the tools decide what runs in one transaction (see ./db.ts), and the
 * same functions can run in Node against a test database.
 *
 * Values always travel as $1, $2... parameters, never inside the SQL text, so
 * nothing a user types can change a statement. The data is shared: every
 * signed-in user with the sales:read scope sees all of it.
 *
 * Postgres returns bigint (counts, sums) as strings, because JavaScript numbers
 * cannot hold every bigint; sums here stay far below 2^53, so Number() is safe.
 */

export type Queryable = Pick<ClientBase, "query">;

export const NAME_MAX = 200;
export const SKU_MAX = 50;
export const LIST_LIMIT_MAX = 100;
export const LIST_LIMIT_DEFAULT = 20;
export const ITEMS_MAX = 50;
export const QUANTITY_MAX = 100_000;
/** Ten million in the currency's main unit, in cents. */
export const PRICE_CENTS_MAX = 1_000_000_000;

/** A problem with the request itself (unknown id, duplicate SKU...): shown to the caller as is. */
export class SalesError extends Error {}

export interface Customer {
  id: number;
  name: string;
  email: string | null;
  createdAt: string;
}

export interface Product {
  id: number;
  sku: string;
  name: string;
  priceCents: number;
  active: boolean;
}

export interface OrderSummary {
  id: number;
  customerId: number;
  customerName: string;
  status: "completed" | "void";
  orderedAt: string;
  itemCount: number;
  totalCents: number;
}

export interface OrderItem {
  lineNo: number;
  productId: number;
  sku: string;
  productName: string;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
}

export interface Order extends OrderSummary {
  createdBy: string;
  items: OrderItem[];
}

/** Postgres error code for a UNIQUE violation. */
const UNIQUE_VIOLATION = "23505";
const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === UNIQUE_VIOLATION;

/** Escapes % and _ so a search for "50%" matches that text, not "50 and anything". */
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

const iso = (value: Date) => value.toISOString();

// ---- customers ---------------------------------------------------------------

export async function addCustomer(db: Queryable, name: string, email: string | null): Promise<Customer> {
  try {
    const { rows } = await db.query(
      `INSERT INTO customers (name, email) VALUES ($1, $2)
       RETURNING id, name, email, created_at`,
      [name, email],
    );
    return toCustomer(rows[0]);
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new SalesError(`A customer with the email ${email} already exists. Call list_customers to find them.`);
    }
    throw err;
  }
}

/** Customers in id order (oldest first), optionally only those whose name or email contains `search`. */
export async function listCustomers(
  db: Queryable,
  opts: { search?: string; limit: number; afterId?: number },
): Promise<{ customers: Customer[]; nextCursor: string | null }> {
  const { rows } = await db.query(
    `SELECT id, name, email, created_at
       FROM customers
      WHERE id > $1
        AND ($2::text IS NULL OR name ILIKE $2 OR email ILIKE $2)
      ORDER BY id
      LIMIT $3`,
    [opts.afterId ?? 0, opts.search ? likePattern(opts.search) : null, opts.limit + 1],
  );
  const page = rows.slice(0, opts.limit).map(toCustomer);
  return { customers: page, nextCursor: rows.length > opts.limit ? String(page.at(-1)!.id) : null };
}

function toCustomer(row: { id: number; name: string; email: string | null; created_at: Date }): Customer {
  return { id: row.id, name: row.name, email: row.email, createdAt: iso(row.created_at) };
}

// ---- products ----------------------------------------------------------------

export async function addProduct(db: Queryable, sku: string, name: string, priceCents: number): Promise<Product> {
  try {
    const { rows } = await db.query(
      `INSERT INTO products (sku, name, price_cents) VALUES ($1, $2, $3)
       RETURNING id, sku, name, price_cents, active`,
      [sku, name, priceCents],
    );
    return toProduct(rows[0]);
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new SalesError(`A product with the SKU ${sku} already exists. Call list_products to find it.`);
    }
    throw err;
  }
}

export async function listProducts(
  db: Queryable,
  opts: { search?: string; includeInactive: boolean; limit: number; afterId?: number },
): Promise<{ products: Product[]; nextCursor: string | null }> {
  const { rows } = await db.query(
    `SELECT id, sku, name, price_cents, active
       FROM products
      WHERE id > $1
        AND ($2::text IS NULL OR name ILIKE $2 OR sku ILIKE $2)
        AND ($3 OR active)
      ORDER BY id
      LIMIT $4`,
    [opts.afterId ?? 0, opts.search ? likePattern(opts.search) : null, opts.includeInactive, opts.limit + 1],
  );
  const page = rows.slice(0, opts.limit).map(toProduct);
  return { products: page, nextCursor: rows.length > opts.limit ? String(page.at(-1)!.id) : null };
}

function toProduct(row: { id: number; sku: string; name: string; price_cents: number; active: boolean }): Product {
  return { id: row.id, sku: row.sku, name: row.name, priceCents: row.price_cents, active: row.active };
}

// ---- orders ------------------------------------------------------------------

/**
 * One row per order with its customer's name and its totals. The LEFT JOIN
 * keeps an order even if it had no lines (record_sale never makes one, but a
 * report should not silently drop it).
 */
const ORDER_SUMMARY_SQL = `
  SELECT o.id, o.customer_id, c.name AS customer_name, o.status, o.ordered_at, o.created_by,
         o.ordered_at::text AS ordered_at_exact,
         count(i.line_no)::int AS item_count,
         coalesce(sum(i.quantity * i.unit_price_cents), 0)::bigint AS total_cents
    FROM orders o
    JOIN customers c ON c.id = o.customer_id
    LEFT JOIN order_items i ON i.order_id = o.id`;

interface OrderSummaryRow {
  id: number;
  customer_id: number;
  customer_name: string;
  status: "completed" | "void";
  ordered_at: Date;
  /** ordered_at as Postgres prints it, to the microsecond (a JS Date keeps only milliseconds). */
  ordered_at_exact: string;
  created_by: string;
  item_count: number;
  total_cents: string;
}

function toOrderSummary(row: OrderSummaryRow): OrderSummary {
  return {
    id: row.id,
    customerId: row.customer_id,
    customerName: row.customer_name,
    status: row.status,
    orderedAt: iso(row.ordered_at),
    itemCount: row.item_count,
    totalCents: Number(row.total_cents),
  };
}

/**
 * The cursor of list_orders: the last order's exact time and id, so paging
 * never skips or repeats an order. The time keeps Postgres's microseconds: a
 * millisecond JS time could skip orders made within the same millisecond.
 */
function encodeOrderCursor(row: OrderSummaryRow): string {
  return btoa(`${row.ordered_at_exact}|${row.id}`).replace(/=+$/, "");
}
const EXACT_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;
export function decodeOrderCursor(cursor: string): { orderedAt: string; id: number } | null {
  try {
    const [orderedAt, id] = atob(cursor).split("|");
    if (!EXACT_TIME.test(orderedAt ?? "") || !/^[1-9]\d{0,9}$/.test(id ?? "")) return null;
    return { orderedAt, id: Number(id) };
  } catch {
    return null;
  }
}

/** Orders newest first, filtered by time range (from inclusive, to exclusive), customer and status. */
export async function listOrders(
  db: Queryable,
  opts: {
    from?: string;
    to?: string;
    customerId?: number;
    status?: "completed" | "void";
    limit: number;
    cursor?: { orderedAt: string; id: number };
  },
): Promise<{ orders: OrderSummary[]; nextCursor: string | null }> {
  const { rows } = await db.query<OrderSummaryRow>(
    `${ORDER_SUMMARY_SQL}
      WHERE ($1::timestamptz IS NULL OR o.ordered_at >= $1)
        AND ($2::timestamptz IS NULL OR o.ordered_at < $2)
        AND ($3::int IS NULL OR o.customer_id = $3)
        AND ($4::text IS NULL OR o.status = $4)
        AND ($5::timestamptz IS NULL OR (o.ordered_at, o.id) < ($5, $6::int))
      GROUP BY o.id, c.name
      ORDER BY o.ordered_at DESC, o.id DESC
      LIMIT $7`,
    [
      opts.from ?? null,
      opts.to ?? null,
      opts.customerId ?? null,
      opts.status ?? null,
      opts.cursor?.orderedAt ?? null,
      opts.cursor?.id ?? null,
      opts.limit + 1,
    ],
  );
  const page = rows.slice(0, opts.limit);
  return {
    orders: page.map(toOrderSummary),
    nextCursor: rows.length > opts.limit ? encodeOrderCursor(page.at(-1)!) : null,
  };
}

export async function getOrder(db: Queryable, id: number): Promise<Order | null> {
  const { rows } = await db.query<OrderSummaryRow>(`${ORDER_SUMMARY_SQL} WHERE o.id = $1 GROUP BY o.id, c.name`, [id]);
  if (rows.length === 0) return null;
  const { rows: items } = await db.query(
    `SELECT i.line_no, i.product_id, p.sku, p.name AS product_name, i.quantity, i.unit_price_cents
       FROM order_items i
       JOIN products p ON p.id = i.product_id
      WHERE i.order_id = $1
      ORDER BY i.line_no`,
    [id],
  );
  return {
    ...toOrderSummary(rows[0]),
    createdBy: rows[0].created_by,
    items: items.map((r) => ({
      lineNo: r.line_no,
      productId: r.product_id,
      sku: r.sku,
      productName: r.product_name,
      quantity: r.quantity,
      unitPriceCents: r.unit_price_cents,
      lineTotalCents: r.quantity * r.unit_price_cents,
    })),
  };
}

/**
 * Records one sale: the order row and one order_items row per product, at
 * each product's current price. Must run inside a transaction (withTransaction)
 * so a failure leaves no half-written order behind.
 */
export async function recordSale(
  db: Queryable,
  sale: { customerId: number; items: { productId: number; quantity: number }[]; createdBy: string },
): Promise<Order> {
  const productIds = sale.items.map((i) => i.productId);
  if (new Set(productIds).size !== productIds.length) {
    throw new SalesError("Each product may appear only once in a sale; add the quantities together instead.");
  }

  const customer = await db.query("SELECT 1 FROM customers WHERE id = $1", [sale.customerId]);
  if (customer.rowCount === 0) {
    throw new SalesError(`No customer with id ${sale.customerId}. Call list_customers to find the id.`);
  }

  // FOR SHARE: no one can change these products' prices until this sale commits.
  const { rows: products } = await db.query<{ id: number; price_cents: number; active: boolean }>(
    "SELECT id, price_cents, active FROM products WHERE id = ANY($1::int[]) FOR SHARE",
    [productIds],
  );
  const byId = new Map(products.map((p) => [p.id, p]));
  const missing = productIds.filter((id) => !byId.has(id));
  if (missing.length) throw new SalesError(`No product with id ${missing.join(", ")}. Call list_products to find ids.`);
  const inactive = productIds.filter((id) => !byId.get(id)!.active);
  if (inactive.length) throw new SalesError(`Product ${inactive.join(", ")} is no longer sold.`);

  const { rows } = await db.query<{ id: number }>(
    "INSERT INTO orders (customer_id, created_by) VALUES ($1, $2) RETURNING id",
    [sale.customerId, sale.createdBy],
  );
  const orderId = rows[0].id;

  // All lines in one statement: unnest turns the arrays into rows.
  await db.query(
    `INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents)
     SELECT $1, line_no, product_id, quantity, unit_price_cents
       FROM unnest($2::smallint[], $3::int[], $4::int[], $5::int[])
         AS t(line_no, product_id, quantity, unit_price_cents)`,
    [
      orderId,
      sale.items.map((_, i) => i + 1),
      productIds,
      sale.items.map((i) => i.quantity),
      sale.items.map((i) => byId.get(i.productId)!.price_cents),
    ],
  );

  return (await getOrder(db, orderId))!;
}

/** Marks an order void. Returns null if there is no such order; voiding twice changes nothing. */
export async function voidOrder(db: Queryable, id: number): Promise<{ order: Order; changed: boolean } | null> {
  const { rowCount } = await db.query("UPDATE orders SET status = 'void' WHERE id = $1 AND status <> 'void'", [id]);
  const order = await getOrder(db, id);
  return order ? { order, changed: rowCount === 1 } : null;
}

// ---- reports -----------------------------------------------------------------

export const GROUP_BY = ["day", "week", "month", "product"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

export interface SummaryRow {
  /** Start of the period (YYYY-MM-DD, UTC) or the product's SKU. */
  key: string;
  /** Product name when grouped by product; the period start otherwise. */
  label: string;
  orders: number;
  units: number;
  revenueCents: number;
}

/**
 * Revenue, units and order counts of completed orders in [from, to), by
 * period or by product, plus the totals. Void orders are left out.
 */
export async function salesSummary(
  db: Queryable,
  opts: { from: string; to: string; groupBy: GroupBy },
): Promise<{ rows: SummaryRow[]; totals: Omit<SummaryRow, "key" | "label"> }> {
  const params = [opts.from, opts.to];
  const completedInRange = `o.status = 'completed' AND o.ordered_at >= $1 AND o.ordered_at < $2`;

  // date_trunc's unit is a value ($3), not SQL text, so it needs no escaping.
  const sql =
    opts.groupBy === "product"
      ? `SELECT p.sku AS key, p.name AS label,
                count(DISTINCT o.id)::bigint AS orders, sum(i.quantity)::bigint AS units,
                sum(i.quantity * i.unit_price_cents)::bigint AS revenue_cents
           FROM orders o
           JOIN order_items i ON i.order_id = o.id
           JOIN products p ON p.id = i.product_id
          WHERE ${completedInRange}
          GROUP BY p.id
          ORDER BY revenue_cents DESC, p.sku`
      : `SELECT to_char(date_trunc($3, o.ordered_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS key,
                count(DISTINCT o.id)::bigint AS orders, sum(i.quantity)::bigint AS units,
                sum(i.quantity * i.unit_price_cents)::bigint AS revenue_cents
           FROM orders o
           JOIN order_items i ON i.order_id = o.id
          WHERE ${completedInRange}
          GROUP BY 1
          ORDER BY 1`;

  const { rows } = await db.query(sql, opts.groupBy === "product" ? params : [...params, opts.groupBy]);
  const result = rows.map((r) => ({
    key: r.key,
    label: r.label ?? r.key,
    orders: Number(r.orders),
    units: Number(r.units),
    revenueCents: Number(r.revenue_cents),
  }));

  const { rows: totals } = await db.query(
    `SELECT count(DISTINCT o.id)::bigint AS orders,
            coalesce(sum(i.quantity), 0)::bigint AS units,
            coalesce(sum(i.quantity * i.unit_price_cents), 0)::bigint AS revenue_cents
       FROM orders o
       JOIN order_items i ON i.order_id = o.id
      WHERE ${completedInRange}`,
    params,
  );
  return {
    rows: result,
    totals: {
      orders: Number(totals[0].orders),
      units: Number(totals[0].units),
      revenueCents: Number(totals[0].revenue_cents),
    },
  };
}
