import { type McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { withClient } from "../db.js";
import { type Principal, SCOPE_READ } from "../principal.js";
import { LIST_LIMIT_MAX, type Order, getOrder, listOrders } from "../sales.js";

/** URI template for one order. `{id}` is an order id as returned by list_orders. */
export const ORDER_URI_TEMPLATE = "sales://order/{id}";
export const ORDER_MIME_TYPE = "text/markdown";
const ORDER_ID_PATTERN = /^[1-9]\d{0,9}$/;

export const orderUri = (id: number) => `sales://order/${id}`;

const money = (cents: number) => (cents / 100).toFixed(2);

/**
 * An order as markdown: heading, customer, status and time, a table of its
 * lines, and the total. Names come from the database, which users write to,
 * so | and newlines are replaced to keep them inside their table cell.
 */
export function orderToMarkdown(order: Order): string {
  const cell = (text: string) => text.replace(/[|\r\n]+/g, " ");
  const lines = order.items.map(
    (i) => `| ${i.lineNo} | ${cell(i.sku)} | ${cell(i.productName)} | ${i.quantity} | ${money(i.unitPriceCents)} | ${money(i.lineTotalCents)} |`,
  );
  return [
    `# Order ${order.id}${order.status === "void" ? " (void)" : ""}`,
    "",
    `Customer: ${cell(order.customerName)} (id ${order.customerId})`,
    `Ordered: ${order.orderedAt}`,
    `Status: ${order.status}`,
    "",
    "| Line | SKU | Product | Qty | Unit price | Line total |",
    "|---:|---|---|---:|---:|---:|",
    ...lines,
    "",
    `Total: ${money(order.totalCents)}`,
    "",
  ].join("\n");
}

/**
 * Registers the sales resources on the given server, for one signed-in user.
 * Called once per request on a freshly built McpServer, like registerTools.
 * Without the sales:read scope orders are neither listed nor readable.
 */
export function registerResources(server: McpServer, principal: Principal): void {
  const canRead = principal.scopes.has(SCOPE_READ);

  server.registerResource(
    "order",
    new ResourceTemplate(ORDER_URI_TEMPLATE, {
      // resources/list in SDK 2.4.0 calls this without a cursor and returns one
      // page, so it lists the newest LIST_LIMIT_MAX orders only. Older orders
      // stay readable by URI and through the list_orders tool.
      list: async () => {
        if (!canRead) return { resources: [] };
        const { orders } = await withClient((db) => listOrders(db, { limit: LIST_LIMIT_MAX }));
        return {
          resources: orders.map((o) => ({
            uri: orderUri(o.id),
            name: `order-${o.id}`,
            title: `Order ${o.id}: ${o.customerName}, ${money(o.totalCents)}${o.status === "void" ? " (void)" : ""}`,
            mimeType: ORDER_MIME_TYPE,
            annotations: { lastModified: o.orderedAt },
          })),
        };
      },
    }),
    {
      title: "Order",
      description:
        "One order as markdown: customer, status, time, a table of its lines and the total. " +
        "Lists the newest 100 orders; any order can be read by its URI.",
      mimeType: ORDER_MIME_TYPE,
    },
    async (uri, { id }) => {
      // Validate before touching the database: the template matches any path segment.
      if (typeof id !== "string" || !ORDER_ID_PATTERN.test(id) || Number(id) > 2_147_483_647) {
        throw new ResourceNotFoundError(uri.href, `No order at ${uri.href}: "${id}" is not an order id`);
      }
      if (!canRead) {
        throw new ResourceNotFoundError(uri.href, `Reading orders needs the "${SCOPE_READ}" permission`);
      }
      const order = await withClient((db) => getOrder(db, Number(id)));
      if (!order) throw new ResourceNotFoundError(uri.href, `No order at ${uri.href}`);
      return { contents: [{ uri: uri.href, mimeType: ORDER_MIME_TYPE, text: orderToMarkdown(order) }] };
    },
  );
}
