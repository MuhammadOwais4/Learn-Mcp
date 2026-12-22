// Adds sample customers, products and about 90 days of orders to the Postgres
// database in DATABASE_URL, so the tools and the summarize_sales prompt have
// something to show.
//
//   npm run pg:seed
//
// DATABASE_URL comes from .dev.vars (the Neon dev branch); a DATABASE_URL set
// in the shell wins. Run npm run pg:migrate on that database first.
//
// Running it again adds nothing: customers are matched by email, products by
// SKU, and orders are only added if there are no seed orders yet. Seed orders
// have created_by = 'seed'. It never deletes anything.
import pg from "pg";
import { describeTarget } from "./lib/migrations.ts";
import { seed } from "./lib/seed.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("\nError: DATABASE_URL is not set. Add it to .dev.vars, or set it in the shell for this command.");
  process.exit(1);
}

try {
  console.log(`Database: ${describeTarget(url)}`);
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  client.on("error", (err) => console.error(`[db] connection error: ${err.message}`));
  await client.connect();
  try {
    const r = await seed(client);
    console.log(`  customers added: ${r.customersAdded}`);
    console.log(`  products added:  ${r.productsAdded}`);
    console.log(
      r.ordersSkipped
        ? "  orders added:    0 (seed orders were already there)"
        : `  orders added:    ${r.ordersAdded} (${r.voidAdded} of them void)`,
    );
    console.log("\nDone.");
  } finally {
    await client.end().catch(() => {});
  }
} catch (err) {
  console.error(`\nError: ${(err as Error).message}`);
  process.exit(1);
}
