// src/sales.ts against a real, migrated Postgres: every SQL statement the
// tools run is executed here.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addCustomer,
  addProduct,
  decodeOrderCursor,
  getOrder,
  listCustomers,
  listOrders,
  listProducts,
  recordSale,
  SalesError,
  salesSummary,
  voidOrder,
  type Queryable,
} from "../src/sales.ts";
import { createTestDatabase, inTransaction, type TestDatabase } from "./helpers.ts";

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(() => db.drop());

const count = async (table: string) => (await db.client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;

/** recordSale the way the record_sale tool runs it: in a transaction. */
const sell = (client: Queryable & Parameters<typeof inTransaction>[0], sale: Parameters<typeof recordSale>[1]) =>
  inTransaction(client, () => recordSale(client, sale));

describe("customers", () => {
  it("are added and returned with their id", async () => {
    const c = await addCustomer(db.client, "Zara Ali", "zara@example.com");
    expect(c).toMatchObject({ name: "Zara Ali", email: "zara@example.com" });
    expect(c.id).toBeGreaterThan(0);
    expect(new Date(c.createdAt).toISOString()).toBe(c.createdAt);
  });

  it("with an email that exists are refused with a SalesError the model can act on", async () => {
    await addCustomer(db.client, "Dup", "dup@example.com");
    const err = await addCustomer(db.client, "Dup again", "dup@example.com").catch((e) => e);
    expect(err).toBeInstanceOf(SalesError);
    expect(err.message).toBe("A customer with the email dup@example.com already exists. Call list_customers to find them.");
  });

  it("are found by part of the name or email, in any case", async () => {
    await addCustomer(db.client, "Search Person", "findme@example.com");
    expect((await listCustomers(db.client, { search: "search pers", limit: 10 })).customers.map((c) => c.email)).toEqual([
      "findme@example.com",
    ]);
    expect((await listCustomers(db.client, { search: "FINDME", limit: 10 })).customers).toHaveLength(1);
  });

  it("search treats % and _ as plain characters", async () => {
    await addCustomer(db.client, "Discount 50% club", null);
    await addCustomer(db.client, "Discount 500 club", null);
    await addCustomer(db.client, "snake_case", null);
    await addCustomer(db.client, "snakeXcase", null);
    expect((await listCustomers(db.client, { search: "50%", limit: 10 })).customers.map((c) => c.name)).toEqual([
      "Discount 50% club",
    ]);
    expect((await listCustomers(db.client, { search: "e_c", limit: 10 })).customers.map((c) => c.name)).toEqual(["snake_case"]);
    expect((await listCustomers(db.client, { search: "%", limit: 10 })).customers.map((c) => c.name)).toEqual([
      "Discount 50% club",
    ]);
  });

  it("are paged in id order without skipping or repeating", async () => {
    for (const n of [1, 2, 3, 4, 5]) await addCustomer(db.client, `Pager ${n}`, null);
    const seen: string[] = [];
    let afterId: number | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await listCustomers(db.client, { search: "Pager", limit: 2, afterId });
      seen.push(...r.customers.map((c) => c.name));
      if (!r.nextCursor) break;
      afterId = Number(r.nextCursor);
    }
    expect(seen).toEqual(["Pager 1", "Pager 2", "Pager 3", "Pager 4", "Pager 5"]);
  });

  it("give no next cursor when the page is exactly the last rows", async () => {
    for (const n of [1, 2]) await addCustomer(db.client, `Exact ${n}`, null);
    expect((await listCustomers(db.client, { search: "Exact", limit: 2 })).nextCursor).toBeNull();
  });
});

describe("products", () => {
  it("are added with the price in cents", async () => {
    const p = await addProduct(db.client, "P-ADD", "Added product", 1999);
    expect(p).toMatchObject({ sku: "P-ADD", name: "Added product", priceCents: 1999, active: true });
  });

  it("with a SKU that exists are refused with a SalesError", async () => {
    await addProduct(db.client, "P-DUP", "One", 1);
    const err = await addProduct(db.client, "P-DUP", "Two", 2).catch((e) => e);
    expect(err).toBeInstanceOf(SalesError);
    expect(err.message).toBe("A product with the SKU P-DUP already exists. Call list_products to find it.");
  });

  it("that are retired are listed only when asked for", async () => {
    const p = await addProduct(db.client, "P-RETIRED", "Retired thing", 100);
    await db.client.query("UPDATE products SET active = false WHERE id = $1", [p.id]);
    expect((await listProducts(db.client, { search: "P-RETIRED", includeInactive: false, limit: 10 })).products).toEqual([]);
    expect((await listProducts(db.client, { search: "P-RETIRED", includeInactive: true, limit: 10 })).products).toEqual([
      { ...p, active: false },
    ]);
  });

  it("are paged in id order", async () => {
    for (const n of [1, 2, 3]) await addProduct(db.client, `PG-${n}`, `Paged ${n}`, n);
    const first = await listProducts(db.client, { search: "PG-", includeInactive: false, limit: 2 });
    const second = await listProducts(db.client, { search: "PG-", includeInactive: false, limit: 2, afterId: Number(first.nextCursor) });
    expect([...first.products, ...second.products].map((p) => p.sku)).toEqual(["PG-1", "PG-2", "PG-3"]);
    expect(second.nextCursor).toBeNull();
  });
});

describe("recording a sale", () => {
  let customerId: number;
  let tea: number;
  let cup: number;
  let retired: number;

  beforeAll(async () => {
    customerId = (await addCustomer(db.client, "Buyer", "buyer@example.com")).id;
    tea = (await addProduct(db.client, "S-TEA", "Tea", 450)).id;
    cup = (await addProduct(db.client, "S-CUP", "Cup", 1200)).id;
    retired = (await addProduct(db.client, "S-OLD", "Old", 999)).id;
    await db.client.query("UPDATE products SET active = false WHERE id = $1", [retired]);
  });

  it("saves the order and its lines at the current prices", async () => {
    const order = await sell(db.client, {
      customerId,
      items: [
        { productId: tea, quantity: 3 },
        { productId: cup, quantity: 1 },
      ],
      createdBy: "user-1",
    });
    expect(order).toMatchObject({ customerId, customerName: "Buyer", status: "completed", createdBy: "user-1", itemCount: 2 });
    expect(order.items).toEqual([
      { lineNo: 1, productId: tea, sku: "S-TEA", productName: "Tea", quantity: 3, unitPriceCents: 450, lineTotalCents: 1350 },
      { lineNo: 2, productId: cup, sku: "S-CUP", productName: "Cup", quantity: 1, unitPriceCents: 1200, lineTotalCents: 1200 },
    ]);
    expect(order.totalCents).toBe(2550);
    expect(await getOrder(db.client, order.id)).toEqual(order);
  });

  it("keeps the price of the sale when the product's price changes later", async () => {
    const order = await sell(db.client, { customerId, items: [{ productId: tea, quantity: 1 }], createdBy: "user-1" });
    await db.client.query("UPDATE products SET price_cents = 9999 WHERE id = $1", [tea]);
    try {
      expect((await getOrder(db.client, order.id))!.totalCents).toBe(450);
    } finally {
      await db.client.query("UPDATE products SET price_cents = 450 WHERE id = $1", [tea]);
    }
  });

  it.each([
    ["an unknown customer", () => ({ customerId: 2147483647, items: [{ productId: tea, quantity: 1 }] }), "No customer with id 2147483647. Call list_customers to find the id."],
    ["unknown products, naming each", () => ({ customerId, items: [{ productId: 2147483646, quantity: 1 }, { productId: tea, quantity: 1 }, { productId: 2147483647, quantity: 1 }] }), "No product with id 2147483646, 2147483647. Call list_products to find ids."],
    ["a retired product", () => ({ customerId, items: [{ productId: retired, quantity: 1 }] }), () => `Product ${retired} is no longer sold.`],
    ["the same product twice", () => ({ customerId, items: [{ productId: tea, quantity: 1 }, { productId: tea, quantity: 2 }] }), "Each product may appear only once in a sale; add the quantities together instead."],
  ])("refuses %s and saves nothing", async (_, sale, message) => {
    const before = [await count("orders"), await count("order_items")];
    const err = await sell(db.client, { ...sale(), createdBy: "user-1" }).catch((e) => e);
    expect(err).toBeInstanceOf(SalesError);
    expect(err.message).toBe(typeof message === "function" ? message() : message);
    expect([await count("orders"), await count("order_items")]).toEqual(before);
  });

  it("leaves no order behind when a line fails after the order row was written", async () => {
    // quantity 0 gets past the checks in recordSale and fails on the order_items CHECK,
    // after the orders row was inserted: the transaction must undo that row too.
    const before = await count("orders");
    const err = await sell(db.client, { customerId, items: [{ productId: tea, quantity: 0 }], createdBy: "user-1" }).catch((e) => e);
    expect(err.code).toBe("23514");
    expect(await count("orders")).toBe(before);
  });

  it("gives sales made at the same time on different connections their own ids and totals", async () => {
    const clients = await Promise.all([1, 2, 3, 4, 5].map(() => db.connect()));
    const orders = await Promise.all(
      clients.map((c, i) => sell(c, { customerId, items: [{ productId: tea, quantity: i + 1 }], createdBy: `user-${i}` })),
    );
    expect(new Set(orders.map((o) => o.id)).size).toBe(5);
    expect(orders.map((o) => o.totalCents)).toEqual([450, 900, 1350, 1800, 2250]);
    await Promise.all(clients.map((c) => c.end()));
  });

  it("can be voided once; voiding again changes nothing", async () => {
    const order = await sell(db.client, { customerId, items: [{ productId: cup, quantity: 1 }], createdBy: "user-1" });
    const first = await voidOrder(db.client, order.id);
    expect(first).toMatchObject({ changed: true, order: { id: order.id, status: "void", totalCents: 1200 } });
    const second = await voidOrder(db.client, order.id);
    expect(second).toMatchObject({ changed: false, order: { status: "void" } });
  });

  it("returns null for an order that does not exist", async () => {
    expect(await getOrder(db.client, 2147483647)).toBeNull();
    expect(await voidOrder(db.client, 2147483647)).toBeNull();
  });
});

// Orders at fixed times, so every number below can be worked out by hand.
// 2026-03-01 is a Sunday; weeks start on Monday (date_trunc('week')).
describe("orders lists and reports", () => {
  let rdb: TestDatabase;
  let c1: number;
  let c2: number;
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    rdb = await createTestDatabase();
    const q = (sql: string, p: unknown[]) => rdb.client.query(sql, p);
    c1 = (await addCustomer(rdb.client, "Customer One", null)).id;
    c2 = (await addCustomer(rdb.client, "Customer Two", null)).id;
    const p1 = (await addProduct(rdb.client, "P1", "Product one", 100)).id;
    const p2 = (await addProduct(rdb.client, "P2", "Product two", 250)).id;

    const orders: [string, number, string, string, [number, number][]][] = [
      ["o1", c1, "2026-03-01T10:00:00Z", "completed", [[p1, 2]]], //          200
      ["o2", c2, "2026-03-01T23:30:00Z", "completed", [[p2, 1]]], //          250  (04:30 on 2 March in Karachi)
      ["o3", c1, "2026-03-02T00:30:00Z", "completed", [[p1, 1], [p2, 2]]], // 600
      ["o4", c2, "2026-03-09T12:00:00Z", "completed", [[p1, 5]]], //          500
      ["o5", c1, "2026-04-15T08:00:00Z", "void", [[p2, 4]]], //               1000, void
      ["o6", c1, "2026-04-20T09:00:00Z", "completed", [[p2, 2]]], //          500
    ];
    for (const [key, customer, at, status, lines] of orders) {
      const { rows } = await q(
        "INSERT INTO orders (customer_id, status, ordered_at, created_by) VALUES ($1, $2, $3, 'test') RETURNING id",
        [customer, status, at],
      );
      ids[key] = rows[0].id;
      for (const [i, [product, quantity]] of lines.entries()) {
        await q(
          `INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents)
           SELECT $1, $2, id, $3, price_cents FROM products WHERE id = $4`,
          [rows[0].id, i + 1, quantity, product],
        );
      }
    }
  });
  afterAll(() => rdb.drop());

  const range = { from: "2026-03-01T00:00:00.000Z", to: "2026-05-01T00:00:00.000Z" };

  it("lists orders newest first with their totals", async () => {
    const { orders, nextCursor } = await listOrders(rdb.client, { ...range, limit: 10 });
    expect(orders.map((o) => o.id)).toEqual(["o6", "o5", "o4", "o3", "o2", "o1"].map((k) => ids[k]));
    expect(orders.map((o) => o.totalCents)).toEqual([500, 1000, 500, 600, 250, 200]);
    expect(orders[3]).toMatchObject({ customerName: "Customer One", itemCount: 2, status: "completed", orderedAt: "2026-03-02T00:30:00.000Z" });
    expect(nextCursor).toBeNull();
  });

  it("filters by customer, by status, and by time (from inclusive, to exclusive)", async () => {
    const list = async (opts: Partial<Parameters<typeof listOrders>[1]>) =>
      (await listOrders(rdb.client, { ...range, limit: 10, ...opts })).orders.map((o) => o.id);
    expect(await list({ customerId: c2 })).toEqual([ids.o4, ids.o2]);
    expect(await list({ status: "void" })).toEqual([ids.o5]);
    expect(await list({ from: "2026-03-02T00:30:00Z", to: "2026-03-09T12:00:00Z" })).toEqual([ids.o3]);
  });

  it("pages by cursor without skipping or repeating", async () => {
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof listOrders>> = await listOrders(rdb.client, {
        ...range,
        limit: 4,
        cursor: cursor ? decodeOrderCursor(cursor)! : undefined,
      });
      seen.push(...page.orders.map((o) => o.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(["o6", "o5", "o4", "o3", "o2", "o1"].map((k) => ids[k]));
  });

  it("pages correctly through orders made at the same time, and within the same millisecond", async () => {
    const customer = (await addCustomer(rdb.client, "Same time", null)).id;
    const times = [
      "2026-06-01 12:00:00.123100+00",
      "2026-06-01 12:00:00.123400+00", // same millisecond as above, later microsecond
      "2026-06-01 12:00:00.123700+00",
      "2026-06-01 12:00:00.5+00",
      "2026-06-01 12:00:00.5+00", //      exactly the same time: the id decides
      "2026-06-01 12:00:00.5+00",
    ];
    const made: number[] = [];
    for (const at of times) {
      made.push(
        (await rdb.client.query("INSERT INTO orders (customer_id, ordered_at, created_by) VALUES ($1, $2, 'test') RETURNING id", [customer, at]))
          .rows[0].id,
      );
    }
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof listOrders>> = await listOrders(rdb.client, {
        customerId: customer,
        limit: 1,
        cursor: cursor ? decodeOrderCursor(cursor)! : undefined,
      });
      seen.push(...page.orders.map((o) => o.id));
      cursor = page.nextCursor;
    } while (cursor);
    // Newest first: the three at .5 (highest id first), then .1237, .1234, .1231.
    expect(seen).toEqual([made[5], made[4], made[3], made[2], made[1], made[0]]);
  });

  it("refuses cursors it did not make", () => {
    expect(decodeOrderCursor("not a cursor")).toBeNull();
    expect(decodeOrderCursor(btoa("2026-01-01 00:00:00+00|0"))).toBeNull(); // id 0
    expect(decodeOrderCursor(btoa("yesterday|5"))).toBeNull();
    expect(decodeOrderCursor(btoa("2026-01-01 00:00:00+00|5); DROP TABLE orders"))).toBeNull();
    expect(decodeOrderCursor(btoa("2026-01-01 00:00:00.123456+00|5"))).toEqual({ orderedAt: "2026-01-01 00:00:00.123456+00", id: 5 });
  });

  it("summarises completed orders by day (UTC), leaving the void one out", async () => {
    const r = await salesSummary(rdb.client, { ...range, groupBy: "day" });
    expect(r.rows).toEqual([
      { key: "2026-03-01", label: "2026-03-01", orders: 2, units: 3, revenueCents: 450 },
      { key: "2026-03-02", label: "2026-03-02", orders: 1, units: 3, revenueCents: 600 },
      { key: "2026-03-09", label: "2026-03-09", orders: 1, units: 5, revenueCents: 500 },
      { key: "2026-04-20", label: "2026-04-20", orders: 1, units: 2, revenueCents: 500 },
    ]);
    expect(r.totals).toEqual({ orders: 5, units: 13, revenueCents: 2050 });
  });

  it("summarises by week (Monday) and by month", async () => {
    const week = await salesSummary(rdb.client, { ...range, groupBy: "week" });
    expect(week.rows.map((r) => [r.key, r.orders, r.units, r.revenueCents])).toEqual([
      ["2026-02-23", 2, 3, 450],
      ["2026-03-02", 1, 3, 600],
      ["2026-03-09", 1, 5, 500],
      ["2026-04-20", 1, 2, 500],
    ]);
    const month = await salesSummary(rdb.client, { ...range, groupBy: "month" });
    expect(month.rows.map((r) => [r.key, r.orders, r.units, r.revenueCents])).toEqual([
      ["2026-03-01", 4, 11, 1550], // o1 to o4
      ["2026-04-01", 1, 2, 500],
    ]);
    expect(month.totals).toEqual(week.totals);
  });

  it("summarises by product, highest revenue first, counting each order once", async () => {
    const r = await salesSummary(rdb.client, { ...range, groupBy: "product" });
    expect(r.rows).toEqual([
      { key: "P2", label: "Product two", orders: 3, units: 5, revenueCents: 1250 },
      { key: "P1", label: "Product one", orders: 3, units: 8, revenueCents: 800 },
    ]);
    expect(r.totals).toEqual({ orders: 5, units: 13, revenueCents: 2050 });
  });

  it("keeps UTC days when the connection's time zone is not UTC", async () => {
    const utc = await salesSummary(rdb.client, { ...range, groupBy: "day" });
    await rdb.client.query("SET TIME ZONE 'Asia/Karachi'");
    try {
      expect(await salesSummary(rdb.client, { ...range, groupBy: "day" })).toEqual(utc);
      // A cursor made under another time zone still pages correctly.
      const first = await listOrders(rdb.client, { ...range, limit: 3 });
      const rest = await listOrders(rdb.client, { ...range, limit: 10, cursor: decodeOrderCursor(first.nextCursor!)! });
      expect([...first.orders, ...rest.orders].map((o) => o.id)).toEqual(["o6", "o5", "o4", "o3", "o2", "o1"].map((k) => ids[k]));
    } finally {
      await rdb.client.query("RESET TIME ZONE");
    }
  });

  it("returns no rows and zero totals for a range without sales", async () => {
    const r = await salesSummary(rdb.client, { from: "2025-01-01T00:00:00Z", to: "2025-02-01T00:00:00Z", groupBy: "day" });
    expect(r).toEqual({ rows: [], totals: { orders: 0, units: 0, revenueCents: 0 } });
  });
});
