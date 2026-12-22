// Sample sales data, used by scripts/pg-seed.ts and by the tests.
//
// Safe to run twice: customers are matched by email and products by SKU
// (existing rows are kept as they are), and the orders are only added if no
// seed order exists yet (orders.created_by = 'seed'). It adds to a database;
// it never deletes or changes rows that are already there.
//
// The data is the same on every run (a fixed random seed), but the order dates
// are counted back from `now`, so the last 90 days always have sales in them.
import type { ClientBase } from "pg";

/** orders.created_by of every seed order (real orders hold a Better Auth user id). */
export const SEED_CREATED_BY = "seed";
export const SEED_DAYS = 90;

export const SEED_CUSTOMERS: { name: string; email: string }[] = [
  { name: "Amina Khan", email: "amina.khan@example.com" },
  { name: "Bilal Ahmed", email: "bilal.ahmed@example.com" },
  { name: "Chen Wei", email: "chen.wei@example.com" },
  { name: "Daniela Rossi", email: "daniela.rossi@example.com" },
  { name: "Emeka Obi", email: "emeka.obi@example.com" },
  { name: "Fatima Noor", email: "fatima.noor@example.com" },
  { name: "Grace Liu", email: "grace.liu@example.com" },
  { name: "Hassan Raza", email: "hassan.raza@example.com" },
];

/** active: false is a retired product: it has old orders but cannot be sold any more. */
export const SEED_PRODUCTS: { sku: string; name: string; priceCents: number; active: boolean }[] = [
  { sku: "TEA-GREEN-100", name: "Green tea, 100 g", priceCents: 450, active: true },
  { sku: "TEA-BLACK-100", name: "Black tea, 100 g", priceCents: 400, active: true },
  { sku: "TEA-CHAI-250", name: "Masala chai, 250 g", priceCents: 950, active: true },
  { sku: "COF-BEANS-500", name: "Coffee beans, 500 g", priceCents: 1600, active: true },
  { sku: "COF-GROUND-250", name: "Ground coffee, 250 g", priceCents: 850, active: true },
  { sku: "MUG-CERAMIC", name: "Ceramic mug", priceCents: 1200, active: true },
  { sku: "POT-GLASS-1L", name: "Glass teapot, 1 l", priceCents: 3200, active: true },
  { sku: "FILTER-PAPER-100", name: "Paper filters, pack of 100", priceCents: 350, active: true },
  { sku: "HONEY-JAR-350", name: "Honey, 350 g jar", priceCents: 780, active: true },
  { sku: "TIN-GIFT-OLD", name: "Gift tin (retired)", priceCents: 2500, active: false },
];

/** Orders on the retired product stop this many days ago. */
const RETIRED_AFTER_DAYS = 60;
/** Every Nth order is void, so reports have something to leave out. */
const VOID_EVERY = 17;

/** A small seeded random number generator (mulberry32): same seed, same numbers. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SeedResult {
  customersAdded: number;
  productsAdded: number;
  ordersAdded: number;
  voidAdded: number;
  /** True if seed orders were already there, so none were added. */
  ordersSkipped: boolean;
}

/** Adds the sample data in one transaction: all of it is saved, or none. */
export async function seed(client: ClientBase, opts: { now?: Date } = {}): Promise<SeedResult> {
  const now = opts.now ?? new Date();

  const { rows: schema } = await client.query<{ migrated: boolean }>(
    `SELECT to_regclass('public.schema_migrations') IS NOT NULL
        AND EXISTS (SELECT 1 FROM schema_migrations WHERE version = 1) AS migrated`,
  ).catch(() => ({ rows: [{ migrated: false }] }));
  if (!schema[0]?.migrated) {
    throw new Error("The sales tables are not there yet. Run npm run pg:migrate on this database first.");
  }

  await client.query("BEGIN");
  try {
    // Same lock as a seed running at the same time, so two runs cannot both add orders.
    await client.query("SELECT pg_advisory_xact_lock($1)", [5_000_502]);

    const customers = await client.query(
      `INSERT INTO customers (name, email)
       SELECT * FROM unnest($1::text[], $2::text[])
       ON CONFLICT (email) DO NOTHING`,
      [SEED_CUSTOMERS.map((c) => c.name), SEED_CUSTOMERS.map((c) => c.email)],
    );
    const products = await client.query(
      `INSERT INTO products (sku, name, price_cents, active)
       SELECT * FROM unnest($1::text[], $2::text[], $3::int[], $4::bool[])
       ON CONFLICT (sku) DO NOTHING`,
      [
        SEED_PRODUCTS.map((p) => p.sku),
        SEED_PRODUCTS.map((p) => p.name),
        SEED_PRODUCTS.map((p) => p.priceCents),
        SEED_PRODUCTS.map((p) => p.active),
      ],
    );

    const result: SeedResult = {
      customersAdded: customers.rowCount ?? 0,
      productsAdded: products.rowCount ?? 0,
      ordersAdded: 0,
      voidAdded: 0,
      ordersSkipped: false,
    };

    const existing = await client.query("SELECT 1 FROM orders WHERE created_by = $1 LIMIT 1", [SEED_CREATED_BY]);
    if (existing.rowCount) {
      result.ordersSkipped = true;
      await client.query("COMMIT");
      return result;
    }

    // Ids and prices as they are in this database (a product that was already
    // there keeps its own price, and the order lines use that price).
    const { rows: customerRows } = await client.query<{ id: number }>(
      "SELECT id FROM customers WHERE email = ANY($1::text[]) ORDER BY id",
      [SEED_CUSTOMERS.map((c) => c.email)],
    );
    const { rows: productRows } = await client.query<{ id: number; sku: string; price_cents: number }>(
      "SELECT id, sku, price_cents FROM products WHERE sku = ANY($1::text[]) ORDER BY id",
      [SEED_PRODUCTS.map((p) => p.sku)],
    );
    const retired = new Set(SEED_PRODUCTS.filter((p) => !p.active).map((p) => p.sku));

    const rand = random(20261221);
    const pick = <T>(list: T[]) => list[Math.floor(rand() * list.length)];
    const DAY_MS = 86_400_000;

    for (let daysBack = SEED_DAYS - 1; daysBack >= 0; daysBack--) {
      const ordersToday = Math.floor(rand() * 4); // 0 to 3 orders a day
      for (let n = 0; n < ordersToday; n++) {
        // A time on that day, never later than now.
        const orderedAt = new Date(now.getTime() - daysBack * DAY_MS - Math.floor(rand() * 20 * 3_600_000));
        const sellable = productRows.filter((p) => !retired.has(p.sku) || daysBack > RETIRED_AFTER_DAYS);

        const lines = new Map<number, { quantity: number; price: number }>();
        const lineCount = 1 + Math.floor(rand() * 3); // 1 to 3 products
        while (lines.size < lineCount) {
          const p = pick(sellable);
          if (!lines.has(p.id)) lines.set(p.id, { quantity: 1 + Math.floor(rand() * 5), price: p.price_cents });
        }

        const isVoid = (result.ordersAdded + 1) % VOID_EVERY === 0;
        const { rows } = await client.query<{ id: number }>(
          `INSERT INTO orders (customer_id, status, ordered_at, created_by) VALUES ($1, $2, $3, $4) RETURNING id`,
          [pick(customerRows).id, isVoid ? "void" : "completed", orderedAt, SEED_CREATED_BY],
        );
        const entries = [...lines.entries()];
        await client.query(
          `INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents)
           SELECT $1, * FROM unnest($2::smallint[], $3::int[], $4::int[], $5::int[])`,
          [
            rows[0].id,
            entries.map((_, i) => i + 1),
            entries.map(([id]) => id),
            entries.map(([, l]) => l.quantity),
            entries.map(([, l]) => l.price),
          ],
        );
        result.ordersAdded++;
        if (isVoid) result.voidAdded++;
      }
    }

    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
