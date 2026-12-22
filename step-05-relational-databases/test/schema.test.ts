// The rules the database itself enforces (pg-migrations/0001_sales.sql), tested
// with plain SQL: they hold even for a statement that skips src/sales.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, errorCode, type TestDatabase } from "./helpers.ts";

const UNIQUE = "23505";
const FOREIGN_KEY = "23503";
const CHECK = "23514";
const NOT_NULL = "23502";
const GENERATED_ALWAYS = "428C9";

let db: TestDatabase;
let customerId: number;
let productId: number;

const q = (sql: string, params: unknown[] = []) => db.client.query(sql, params);

beforeAll(async () => {
  db = await createTestDatabase();
  customerId = (await q("INSERT INTO customers (name, email) VALUES ('Ali', 'ali@example.com') RETURNING id")).rows[0].id;
  productId = (await q("INSERT INTO products (sku, name, price_cents) VALUES ('TEA', 'Tea', 450) RETURNING id")).rows[0].id;
});
afterAll(() => db.drop());

async function newOrder() {
  return (await q("INSERT INTO orders (customer_id, created_by) VALUES ($1, 'u1') RETURNING id", [customerId])).rows[0].id as number;
}

describe("primary keys", () => {
  it("are numbered by the database, and cannot be set by hand", async () => {
    const { rows } = await q("INSERT INTO customers (name) VALUES ('A'), ('B') RETURNING id");
    expect(rows[1].id).toBe(rows[0].id + 1);
    expect(await errorCode(q("INSERT INTO customers (id, name) VALUES (999, 'C')"))).toBe(GENERATED_ALWAYS);
  });

  it("of order_items is (order_id, line_no): one line number once per order", async () => {
    const orderId = await newOrder();
    const line = "INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, 1, $2, 1, 450)";
    await q(line, [orderId, productId]);
    expect(await errorCode(q(line, [orderId, productId]))).toBe(UNIQUE);
    // The same line number in another order is fine.
    await q(line, [await newOrder(), productId]);
  });
});

describe("unique columns", () => {
  it("refuse a second customer with the same email", async () => {
    expect(await errorCode(q("INSERT INTO customers (name, email) VALUES ('Ali 2', 'ali@example.com')"))).toBe(UNIQUE);
  });

  it("allow many customers without an email (NULLs are not equal)", async () => {
    await q("INSERT INTO customers (name) VALUES ('No email 1'), ('No email 2')");
  });

  it("refuse a second product with the same SKU", async () => {
    expect(await errorCode(q("INSERT INTO products (sku, name, price_cents) VALUES ('TEA', 'Other', 1)"))).toBe(UNIQUE);
  });
});

describe("foreign keys", () => {
  it("refuse an order for a customer that does not exist", async () => {
    expect(await errorCode(q("INSERT INTO orders (customer_id, created_by) VALUES (2147483647, 'u1')"))).toBe(FOREIGN_KEY);
  });

  it("refuse a line for a product that does not exist", async () => {
    const orderId = await newOrder();
    expect(
      await errorCode(
        q("INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, 1, 2147483647, 1, 1)", [orderId]),
      ),
    ).toBe(FOREIGN_KEY);
  });

  it("refuse deleting a customer or product that orders point to", async () => {
    const orderId = await newOrder();
    await q("INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, 1, $2, 1, 450)", [orderId, productId]);
    expect(await errorCode(q("DELETE FROM customers WHERE id = $1", [customerId]))).toBe(FOREIGN_KEY);
    expect(await errorCode(q("DELETE FROM products WHERE id = $1", [productId]))).toBe(FOREIGN_KEY);
  });

  it("delete an order's lines with the order (ON DELETE CASCADE)", async () => {
    const orderId = await newOrder();
    await q("INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, 1, $2, 2, 450)", [orderId, productId]);
    await q("DELETE FROM orders WHERE id = $1", [orderId]);
    expect((await q("SELECT count(*)::int AS n FROM order_items WHERE order_id = $1", [orderId])).rows[0].n).toBe(0);
  });
});

describe("checks and NOT NULL", () => {
  it.each([
    ["an empty customer name", "INSERT INTO customers (name) VALUES ('')", CHECK],
    ["a 201-character customer name", `INSERT INTO customers (name) VALUES ('${"x".repeat(201)}')`, CHECK],
    ["a customer without a name", "INSERT INTO customers (email) VALUES ('x@example.com')", NOT_NULL],
    ["a negative price", "INSERT INTO products (sku, name, price_cents) VALUES ('NEG', 'Neg', -1)", CHECK],
    ["a 51-character SKU", `INSERT INTO products (sku, name, price_cents) VALUES ('${"S".repeat(51)}', 'Long', 1)`, CHECK],
    ["a product without a price", "INSERT INTO products (sku, name) VALUES ('NOPRICE', 'No price')", NOT_NULL],
  ])("refuse %s", async (_, sql, code) => {
    expect(await errorCode(q(sql))).toBe(code);
  });

  it("refuse an order status other than completed or void", async () => {
    expect(await errorCode(q("INSERT INTO orders (customer_id, status, created_by) VALUES ($1, 'refunded', 'u1')", [customerId]))).toBe(CHECK);
  });

  it("refuse an order without created_by", async () => {
    expect(await errorCode(q("INSERT INTO orders (customer_id) VALUES ($1)", [customerId]))).toBe(NOT_NULL);
  });

  it.each([
    ["quantity 0", 1, 0, 450],
    ["line number 0", 0, 1, 450],
    ["a negative unit price", 1, 1, -1],
  ])("refuse an order line with %s", async (_, lineNo, quantity, price) => {
    const orderId = await newOrder();
    expect(
      await errorCode(
        q("INSERT INTO order_items (order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4, $5)", [
          orderId,
          lineNo,
          productId,
          quantity,
          price,
        ]),
      ),
    ).toBe(CHECK);
  });

  it("give new rows their defaults: completed, active, now()", async () => {
    const order = (await q("INSERT INTO orders (customer_id, created_by) VALUES ($1, 'u1') RETURNING status, ordered_at", [customerId])).rows[0];
    expect(order.status).toBe("completed");
    expect(Math.abs(order.ordered_at.getTime() - Date.now())).toBeLessThan(60_000);
    const product = (await q("INSERT INTO products (sku, name, price_cents) VALUES ('DEF', 'Defaults', 1) RETURNING active")).rows[0];
    expect(product.active).toBe(true);
  });
});
