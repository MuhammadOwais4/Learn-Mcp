import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { day, daysAgo, endOf, startOf, today } from "../dates.js";
import { withClient, withTransaction } from "../db.js";
import { type Principal, SCOPE_READ, SCOPE_WRITE, missingScope, securitySchemes } from "../principal.js";
import {
  GROUP_BY,
  ITEMS_MAX,
  LIST_LIMIT_DEFAULT,
  LIST_LIMIT_MAX,
  NAME_MAX,
  PRICE_CENTS_MAX,
  QUANTITY_MAX,
  SKU_MAX,
  SalesError,
  addCustomer,
  addProduct,
  decodeOrderCursor,
  getOrder,
  listCustomers,
  listOrders,
  listProducts,
  recordSale,
  salesSummary,
  voidOrder,
} from "../sales.js";

// ---- Shared schemas -------------------------------------------------------

/** Ids are Postgres integers: 1 to 2^31 - 1. */
const id = (what: string) =>
  z.number().int().min(1).max(2_147_483_647).describe(`${what} id, as returned by the list and add tools`);

const limit = z
  .number()
  .int()
  .min(1)
  .max(LIST_LIMIT_MAX)
  .default(LIST_LIMIT_DEFAULT)
  .describe(`How many to return, 1 to ${LIST_LIMIT_MAX}. Defaults to ${LIST_LIMIT_DEFAULT}.`);

const cursor = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe("nextCursor from the previous call, to get the next page. Omit for the first page.");

const nextCursor = z.string().nullable().describe("Pass as cursor to get the next page; null when there are no more");

const search = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .optional()
  .describe("Only those whose name (or email / SKU) contains this text, ignoring case");

const cents = z.number().int().describe("Amount in cents of the shop's currency (1250 = 12.50)");

const customer = z.object({
  id: z.number().int(),
  name: z.string(),
  email: z.string().nullable(),
  createdAt: z.string().describe("ISO 8601 UTC"),
});

const product = z.object({
  id: z.number().int(),
  sku: z.string().describe("Product code"),
  name: z.string(),
  priceCents: cents.describe("Current price in cents"),
  active: z.boolean().describe("False when the product is no longer sold"),
});

const orderSummary = z.object({
  id: z.number().int(),
  customerId: z.number().int(),
  customerName: z.string(),
  status: z.enum(["completed", "void"]).describe("void orders are cancelled and left out of sales_summary"),
  orderedAt: z.string().describe("ISO 8601 UTC"),
  itemCount: z.number().int().describe("Number of lines (products) in the order"),
  totalCents: cents.describe("Order total in cents"),
});

const order = orderSummary.extend({
  createdBy: z.string().describe("Id of the user who recorded the sale"),
  items: z.array(
    z.object({
      lineNo: z.number().int(),
      productId: z.number().int(),
      sku: z.string(),
      productName: z.string(),
      quantity: z.number().int(),
      unitPriceCents: cents.describe("Price per unit at the time of sale, in cents"),
      lineTotalCents: cents.describe("quantity × unitPriceCents"),
    }),
  ),
});

// ---- Results ----------------------------------------------------------------

const asText = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value, null, 2) }];
const ok = <T extends object>(value: T, text?: string) => ({
  content: text ? [{ type: "text" as const, text }] : asText(value),
  structuredContent: value as Record<string, unknown>,
});
const toolError = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

/**
 * Runs one tool's database work. A SalesError (unknown id, duplicate SKU...)
 * goes back to the model as is, so it can correct the call. Anything else
 * (Neon unreachable, a timeout, a bug) is logged with its details and the
 * model gets a short message without them.
 */
async function guarded<T>(work: () => Promise<T>, respond: (value: T) => ReturnType<typeof ok> | ReturnType<typeof toolError>) {
  try {
    return respond(await work());
  } catch (err) {
    if (err instanceof SalesError) return toolError(err.message);
    console.error(`[tools] database error: ${(err as Error).message}`);
    return toolError("The sales database could not complete this request. Try again in a moment.");
  }
}

/** A cursor that only ever carries an id (customers, products). */
const idCursor = (value: string | undefined) => (value && /^[1-9]\d{0,9}$/.test(value) ? Number(value) : undefined);
const badCursor = toolError("That cursor is not valid. Call again without a cursor to start from the first page.");

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * Registers every tool on the given server, for one signed-in user. Called
 * once per request on a freshly built McpServer: keep this free of
 * module-level mutable state. The sales data in Neon is shared by every user;
 * the scopes decide who may read it (sales:read) and change it (sales:write).
 */
export function registerTools(server: McpServer, principal: Principal): void {
  // ---- customers

  server.registerTool(
    "list_customers",
    {
      title: "List customers",
      description:
        "Lists customers in the order they were added, with id, name and email. Use it to find a customer's id " +
        "for record_sale or list_orders. Pass search to filter by name or email. If nextCursor is not null, call " +
        "again with that cursor for the next page.",
      inputSchema: z.object({ search, limit, cursor }),
      outputSchema: z.object({ customers: z.array(customer), nextCursor }),
      annotations: READ_ONLY,
      _meta: securitySchemes(SCOPE_READ),
    },
    async ({ search, limit, cursor }) => {
      const denied = missingScope(principal, SCOPE_READ);
      if (denied) return denied;
      const afterId = idCursor(cursor);
      if (cursor && afterId === undefined) return badCursor;
      return guarded(() => withClient((db) => listCustomers(db, { search, limit, afterId })), (r) => ok(r));
    },
  );

  server.registerTool(
    "add_customer",
    {
      title: "Add customer",
      description:
        "Adds a new customer and returns their id. Check list_customers first so the same person is not added " +
        "twice; an email can belong to only one customer.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(NAME_MAX).describe(`Customer's name, 1 to ${NAME_MAX} characters`),
        email: z.email().max(254).optional().describe("Customer's email address, if known"),
      }),
      outputSchema: customer,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: securitySchemes(SCOPE_WRITE),
    },
    async ({ name, email }) => {
      const denied = missingScope(principal, SCOPE_WRITE);
      if (denied) return denied;
      return guarded(
        () => withClient((db) => addCustomer(db, name, email?.toLowerCase() ?? null)),
        (c) => ok(c, `Added customer ${c.id}: ${c.name}`),
      );
    },
  );

  // ---- products

  server.registerTool(
    "list_products",
    {
      title: "List products",
      description:
        "Lists products with id, SKU, name and current price in cents. Use it to find product ids for " +
        "record_sale. Only products still on sale are listed unless includeInactive is true. Pass search to " +
        "filter by name or SKU. If nextCursor is not null, call again with that cursor for the next page.",
      inputSchema: z.object({
        search,
        includeInactive: z.boolean().default(false).describe("Also list products that are no longer sold"),
        limit,
        cursor,
      }),
      outputSchema: z.object({ products: z.array(product), nextCursor }),
      annotations: READ_ONLY,
      _meta: securitySchemes(SCOPE_READ),
    },
    async ({ search, includeInactive, limit, cursor }) => {
      const denied = missingScope(principal, SCOPE_READ);
      if (denied) return denied;
      const afterId = idCursor(cursor);
      if (cursor && afterId === undefined) return badCursor;
      return guarded(
        () => withClient((db) => listProducts(db, { search, includeInactive, limit, afterId })),
        (r) => ok(r),
      );
    },
  );

  server.registerTool(
    "add_product",
    {
      title: "Add product",
      description:
        "Adds a product to the catalogue and returns its id. The SKU must be new; check list_products first. " +
        "The price is in cents (12.50 is 1250).",
      inputSchema: z.object({
        sku: z
          .string()
          .trim()
          .min(1)
          .max(SKU_MAX)
          .regex(/^[A-Za-z0-9._-]+$/, "use letters, digits, '.', '_' or '-'")
          .describe(`Product code, unique, e.g. "TEA-100G"`),
        name: z.string().trim().min(1).max(NAME_MAX).describe(`Product name, 1 to ${NAME_MAX} characters`),
        priceCents: z.number().int().min(0).max(PRICE_CENTS_MAX).describe("Price per unit in cents, e.g. 1250 for 12.50"),
      }),
      outputSchema: product,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: securitySchemes(SCOPE_WRITE),
    },
    async ({ sku, name, priceCents }) => {
      const denied = missingScope(principal, SCOPE_WRITE);
      if (denied) return denied;
      return guarded(
        () => withClient((db) => addProduct(db, sku.toUpperCase(), name, priceCents)),
        (p) => ok(p, `Added product ${p.id}: ${p.sku} ${p.name} at ${p.priceCents} cents`),
      );
    },
  );

  // ---- orders

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists orders newest first with customer, status, number of lines and total in cents. Filter by a range " +
        "of days (from and to are both included, UTC), by customerId or by status. Does not return the lines: " +
        "call get_order for those. If nextCursor is not null, call again with that cursor (and the same filters).",
      inputSchema: z.object({
        from: day.optional().describe("First day to include, YYYY-MM-DD (UTC)"),
        to: day.optional().describe("Last day to include, YYYY-MM-DD (UTC)"),
        customerId: id("Customer").optional(),
        status: z.enum(["completed", "void"]).optional().describe("Only orders with this status"),
        limit,
        cursor,
      }),
      outputSchema: z.object({ orders: z.array(orderSummary), nextCursor }),
      annotations: READ_ONLY,
      _meta: securitySchemes(SCOPE_READ),
    },
    async ({ from, to, customerId, status, limit, cursor }) => {
      const denied = missingScope(principal, SCOPE_READ);
      if (denied) return denied;
      if (from && to && from > to) return toolError("from must be on or before to.");
      const position = cursor ? decodeOrderCursor(cursor) : undefined;
      if (position === null) return badCursor;
      return guarded(
        () =>
          withClient((db) =>
            listOrders(db, {
              from: from && startOf(from),
              to: to && endOf(to),
              customerId,
              status,
              limit,
              cursor: position,
            }),
          ),
        (r) => ok(r),
      );
    },
  );

  server.registerTool(
    "get_order",
    {
      title: "Get order",
      description:
        "Returns one order in full: customer, status, time, total, and each line with product, quantity and " +
        "price. If you don't know the id, call list_orders first.",
      inputSchema: z.object({ id: id("Order") }),
      outputSchema: order,
      annotations: READ_ONLY,
      _meta: securitySchemes(SCOPE_READ),
    },
    async ({ id }) => {
      const denied = missingScope(principal, SCOPE_READ);
      if (denied) return denied;
      return guarded(
        () => withClient((db) => getOrder(db, id)),
        (o) => (o ? ok(o) : toolError(`No order with id ${id}. Call list_orders to see order ids.`)),
      );
    },
  );

  server.registerTool(
    "record_sale",
    {
      title: "Record sale",
      description:
        "Records a sale to one customer: one line per product with a quantity. Each line is charged at the " +
        "product's current price. Find ids with list_customers and list_products first. Every call records a " +
        "new order, so call it once per sale. Returns the saved order with its total.",
      inputSchema: z.object({
        customerId: id("Customer"),
        items: z
          .array(
            z.object({
              productId: id("Product"),
              quantity: z.number().int().min(1).max(QUANTITY_MAX).describe("How many units, at least 1"),
            }),
          )
          .min(1)
          .max(ITEMS_MAX)
          .describe(`The products sold, 1 to ${ITEMS_MAX} lines, each product at most once`),
      }),
      outputSchema: order,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: securitySchemes(SCOPE_WRITE),
    },
    async ({ customerId, items }) => {
      const denied = missingScope(principal, SCOPE_WRITE);
      if (denied) return denied;
      return guarded(
        () => withTransaction((db) => recordSale(db, { customerId, items, createdBy: principal.userId })),
        (o) => ok(o, `Recorded order ${o.id} for ${o.customerName}: ${o.itemCount} line(s), total ${o.totalCents} cents`),
      );
    },
  );

  server.registerTool(
    "void_order",
    {
      title: "Void order",
      description:
        "Cancels an order by marking it void. The order is kept for the record but no longer counts in " +
        "sales_summary. It cannot be un-voided. Use it only when the user asks to cancel or void a specific order.",
      inputSchema: z.object({ id: id("Order") }),
      outputSchema: order,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      _meta: securitySchemes(SCOPE_WRITE),
    },
    async ({ id }) => {
      const denied = missingScope(principal, SCOPE_WRITE);
      if (denied) return denied;
      return guarded(
        () => withTransaction((db) => voidOrder(db, id)),
        (r) =>
          r
            ? ok(r.order, r.changed ? `Voided order ${id}.` : `Order ${id} was already void; nothing changed.`)
            : toolError(`No order with id ${id}. Call list_orders to see order ids.`),
      );
    },
  );

  // ---- reports

  server.registerTool(
    "sales_summary",
    {
      title: "Sales summary",
      description:
        "Totals of completed orders (void ones are left out) for a range of days: number of orders, units sold " +
        "and revenue in cents, grouped by day, week, month or product, plus overall totals. Without from/to it " +
        "covers the last 30 days including today (UTC). Weeks start on Monday.",
      inputSchema: z.object({
        from: day.optional().describe("First day to include, YYYY-MM-DD (UTC). Defaults to 29 days ago."),
        to: day.optional().describe("Last day to include, YYYY-MM-DD (UTC). Defaults to today."),
        groupBy: z.enum(GROUP_BY).default("day").describe("How to group the rows. Defaults to day."),
      }),
      outputSchema: z.object({
        from: z.string(),
        to: z.string(),
        groupBy: z.enum(GROUP_BY),
        rows: z.array(
          z.object({
            key: z.string().describe("Period start (YYYY-MM-DD) or product SKU"),
            label: z.string().describe("Period start, or product name"),
            orders: z.number().int(),
            units: z.number().int(),
            revenueCents: cents,
          }),
        ),
        totals: z.object({ orders: z.number().int(), units: z.number().int(), revenueCents: cents }),
      }),
      annotations: READ_ONLY,
      _meta: securitySchemes(SCOPE_READ),
    },
    async ({ from = daysAgo(29), to = today(), groupBy }) => {
      const denied = missingScope(principal, SCOPE_READ);
      if (denied) return denied;
      if (from > to) return toolError("from must be on or before to.");
      return guarded(
        () => withClient((db) => salesSummary(db, { from: startOf(from), to: endOf(to), groupBy })),
        (r) => ok({ from, to, groupBy, ...r }),
      );
    },
  );
}
