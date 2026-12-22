import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEED_CREATED_BY, SEED_CUSTOMERS, SEED_DAYS, SEED_PRODUCTS, seed } from "../scripts/lib/seed.ts";
import { createTestDatabase, type TestDatabase } from "./helpers.ts";

const NOW = new Date("2026-12-21T12:00:00Z");
const DAY_MS = 86_400_000;

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  // A customer that is already there with a seed email must be kept as it is.
  await db.client.query("INSERT INTO customers (name, email) VALUES ('Amina (mine)', 'amina.khan@example.com')");
});
afterAll(() => db.drop());

const one = async (sql: string, params: unknown[] = []) => (await db.client.query(sql, params)).rows[0];

describe("the seed", () => {
  let first: Awaited<ReturnType<typeof seed>>;
  beforeAll(async () => {
    first = await seed(db.client, { now: NOW });
  });

  it("adds the customers and products that are not there yet", () => {
    expect(first.customersAdded).toBe(SEED_CUSTOMERS.length - 1);
    expect(first.productsAdded).toBe(SEED_PRODUCTS.length);
  });

  it("keeps a row that was already there", async () => {
    expect((await one("SELECT name FROM customers WHERE email = 'amina.khan@example.com'")).name).toBe("Amina (mine)");
  });

  it("adds orders spread over the last 90 days, none in the future, some void", async () => {
    expect(first.ordersAdded).toBeGreaterThan(SEED_DAYS);
    expect(first.voidAdded).toBeGreaterThan(0);
    const r = await one(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'void')::int AS void,
              min(ordered_at) AS first, max(ordered_at) AS last, count(DISTINCT ordered_at::date)::int AS days
         FROM orders WHERE created_by = $1`,
      [SEED_CREATED_BY],
    );
    expect(r.n).toBe(first.ordersAdded);
    expect(r.void).toBe(first.voidAdded);
    expect(r.first.getTime()).toBeGreaterThan(NOW.getTime() - (SEED_DAYS + 1) * DAY_MS);
    expect(r.last.getTime()).toBeLessThanOrEqual(NOW.getTime());
    expect(r.days).toBeGreaterThan(SEED_DAYS / 2);
  });

  it("gives every order 1 to 3 lines, at the product's price", async () => {
    const r = await one(
      `SELECT min(n)::int AS min, max(n)::int AS max FROM (
         SELECT count(i.line_no) AS n FROM orders o LEFT JOIN order_items i ON i.order_id = o.id
          WHERE o.created_by = $1 GROUP BY o.id) t`,
      [SEED_CREATED_BY],
    );
    expect([r.min, r.max]).toEqual([1, 3]);
    const wrongPrice = await one(
      "SELECT count(*)::int AS n FROM order_items i JOIN products p ON p.id = i.product_id WHERE i.unit_price_cents <> p.price_cents",
    );
    expect(wrongPrice.n).toBe(0);
  });

  it("sells the retired product only before it was retired", async () => {
    const r = await one(
      `SELECT count(*)::int AS n, max(o.ordered_at) AS last
         FROM order_items i JOIN products p ON p.id = i.product_id JOIN orders o ON o.id = i.order_id
        WHERE NOT p.active`,
    );
    expect(r.n).toBeGreaterThan(0);
    expect(r.last.getTime()).toBeLessThan(NOW.getTime() - 60 * DAY_MS);
  });

  it("adds nothing when run again", async () => {
    const before = await one("SELECT (SELECT count(*) FROM customers)::int AS c, (SELECT count(*) FROM products)::int AS p, (SELECT count(*) FROM orders)::int AS o");
    const again = await seed(db.client, { now: NOW });
    expect(again).toEqual({ customersAdded: 0, productsAdded: 0, ordersAdded: 0, voidAdded: 0, ordersSkipped: true });
    expect(await one("SELECT (SELECT count(*) FROM customers)::int AS c, (SELECT count(*) FROM products)::int AS p, (SELECT count(*) FROM orders)::int AS o")).toEqual(before);
  });

  it("makes the same orders on another database (fixed random seed)", async () => {
    const other = await createTestDatabase();
    try {
      await seed(other.client, { now: NOW });
      const totals = (c: typeof db.client) =>
        c.query(
          `SELECT count(*)::int AS lines, sum(quantity * unit_price_cents)::bigint AS cents
             FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.created_by = 'seed'`,
        ).then((r) => r.rows[0]);
      expect(await totals(other.client)).toEqual(await totals(db.client));
    } finally {
      await other.drop();
    }
  });
});

describe("the seed on a database that was not migrated", () => {
  it("stops with a message saying to run the migrations first", async () => {
    const empty = await createTestDatabase({ migrated: false });
    try {
      await expect(seed(empty.client)).rejects.toThrow("The sales tables are not there yet. Run npm run pg:migrate on this database first.");
    } finally {
      await empty.drop();
    }
  });
});
