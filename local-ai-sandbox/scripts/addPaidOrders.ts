/**
 * Adds a batch of extra demo orders that Amazon has already paid (RELEASED Shipment transactions),
 * on top of the existing 270-order demo set, so the SyteLine "paid orders only" sync always has
 * something to stage.
 *
 * - Orders come from the same generator as demo:seed, with a different PRNG seed, and every one
 *   is forced to SHIPPED (fully fulfilled, charged).
 * - IDs use the 998- prefix (the base set uses 999-), so the two sets never collide.
 * - Orders are dated 3 to 13 weeks before now, so their Shipment transactions post in closed
 *   settlement periods and come out RELEASED. A refund/adjustment that posts within the last
 *   14 days stays DEFERRED, the same as the base set.
 * - Account-level reserve transactions are left out, and settlement group IDs get their own
 *   FEG-998xxxxx range, so nothing in the existing finance data is touched.
 *
 * Usage (sandbox running):
 *   SANDBOX_URL=http://localhost:9001 PAID_COUNT=200 npx tsx scripts/addPaidOrders.ts
 * Re-running replaces the previous 998- batch.
 */
import { generateFbaOrders, money, parseCents, type OrderRecord } from "./demo/syntheticFbaOrders.js";
import { generateFinancialData, checkReconciliation, type FinancialEventGroup } from "./demo/syntheticFinances.js";

const BASE_URL = (process.env.SANDBOX_URL ?? "http://localhost:9001").replace(/\/+$/, "");
const COUNT = Number.parseInt(process.env.PAID_COUNT ?? "200", 10);
const SEED = Number.parseInt(process.env.PAID_SEED ?? "20261208", 10);
const ID_PREFIX = "998-";
const GROUP_PREFIX = "FEG-998";

/** One HTTP call, retried a few times on network errors (hosted sandboxes drop connections now and then). */
async function request(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
      return { status: response.status, text: await response.text() };
    } catch (error) {
      if (attempt >= 5) throw new Error(`${method} ${path} failed after ${String(attempt)} attempts: ${String(error)}`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

function hours(date: Date, h: number): Date {
  return new Date(date.getTime() + h * 3600 * 1000);
}

function iso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Rewrites a generated order into a fully shipped, paid order in the 998- ID range. */
function toPaidOrder(order: OrderRecord, index: number): OrderRecord {
  const swap = (id: string): string => ID_PREFIX + id.slice(4);
  const created = new Date(order.createdTime);
  order.orderId = swap(order.orderId);
  order.orderAliases = [{ aliasId: `DEMO-P${String(index + 1).padStart(4, "0")}`, aliasType: "SELLER_ORDER_ID" }];
  order.lastUpdatedTime = iso(hours(created, 36));
  order.fulfillment.fulfillmentStatus = "SHIPPED";
  for (const item of order.orderItems) {
    item.orderItemId = swap(item.orderItemId);
    item.fulfillment = { quantityFulfilled: item.quantityOrdered, quantityUnfulfilled: 0 };
    delete (item as { cancellation?: unknown }).cancellation;
  }
  order.payment = { paymentExecutions: [{ paymentMethod: "CreditCard", paymentAmount: money(parseCents(order.proceeds.grandTotal.amount)) }] };
  return order;
}

/**
 * The 998- orders already in the sandbox (raw records from /data), in generation order; empty if there are none.
 * Sorted by order ID, not date: the ID follows the generator's index, and the finance generator samples
 * refunds/adjustments by position, so the same order must come back to keep them on the same orders.
 */
async function existingPaidOrders(): Promise<OrderRecord[]> {
  const result = await request("GET", "/data");
  if (result.status !== 200) return [];
  const data = JSON.parse(result.text) as { orders?: Record<string, OrderRecord> };
  return Object.values(data.orders ?? {})
    .filter((o) => typeof o.orderId === "string" && o.orderId.startsWith(ID_PREFIX))
    .sort((a, b) => a.orderId.localeCompare(b.orderId));
}

async function main(): Promise<void> {
  const now = new Date(Math.floor(Date.now() / 3600000) * 3600000);
  // Re-running keeps the orders that are already there (they may be staged in SyteLine already) and only
  // regenerates their finance data. Otherwise generate them: the generator places orders between
  // anchor-93 and anchor-3 days; anchor 18 days ago => 3 to 13 weeks old.
  const existing = await existingPaidOrders();
  const reuseOrders = existing.length === COUNT;
  const orders = reuseOrders ? existing : generateFbaOrders({ seed: SEED, count: COUNT, anchor: hours(now, -18 * 24) }).map(toPaidOrder);
  console.log(reuseOrders ? `Reusing the ${String(COUNT)} existing ${ID_PREFIX} orders; regenerating their finance data.` : `Generating ${String(COUNT)} new ${ID_PREFIX} orders.`);

  const generated = generateFinancialData(orders, { seed: SEED, anchor: now });
  const transactions = generated.transactions.filter((t) => t.transactionType !== "Reserve");
  const renamed = new Map<string, string>();
  for (const t of transactions) {
    for (const ri of t.relatedIdentifiers) {
      if (ri.relatedIdentifierName !== "FINANCIAL_EVENT_GROUP_ID") continue;
      const newId = renamed.get(ri.relatedIdentifierValue) ?? `${GROUP_PREFIX}${String(renamed.size + 1).padStart(5, "0")}`;
      renamed.set(ri.relatedIdentifierValue, newId);
      ri.relatedIdentifierValue = newId;
    }
  }
  const groups: FinancialEventGroup[] = generated.settlementGroups
    .filter((g) => renamed.has(g.FinancialEventGroupId))
    .map((g) => {
      const id = renamed.get(g.FinancialEventGroupId) ?? g.FinancialEventGroupId;
      const cents = transactions
        .filter((t) => t.relatedIdentifiers.some((ri) => ri.relatedIdentifierName === "FINANCIAL_EVENT_GROUP_ID" && ri.relatedIdentifierValue === id))
        .reduce((sum, t) => sum + parseCents(t.totalAmount.amount), 0);
      const total = { CurrencyCode: "USD", CurrencyAmount: cents / 100 };
      return { ...g, FinancialEventGroupId: id, TraceId: id.replace("FEG", "TRACE"), OriginalTotal: total, ConvertedTotal: total };
    });

  const problems = checkReconciliation(transactions, groups);
  if (problems.length > 0) throw new Error(`Generated data does not reconcile: ${JSON.stringify(problems.slice(0, 3))}`);

  // Replace any earlier 998- batch (the manage endpoints reject an ID that already exists).
  // Every possible transaction ID is cleared, not just the ones generated now, so a refund/adjustment
  // that is no longer sampled does not linger.
  if (!reuseOrders) for (const o of orders) await request("DELETE", `/manage/orders/${o.orderId}`);
  for (const o of orders) {
    for (const suffix of ["SHIP", "REFUND", "ADJ"]) await request("DELETE", `/manage/finances/transactions/TXN-${o.orderId}-${suffix}`);
  }
  for (const g of groups) await request("DELETE", `/manage/finances/eventGroups/${g.FinancialEventGroupId}`);

  let okOrders = reuseOrders ? orders.length : 0;
  let okTxns = 0;
  let okGroups = 0;
  if (!reuseOrders) {
    for (const o of orders) {
      const r = await request("POST", "/manage/orders", o);
      if (r.status === 201) okOrders++;
      else console.error(`order ${o.orderId}: HTTP ${String(r.status)} ${r.text.slice(0, 300)}`);
    }
  }
  for (const t of transactions) {
    const r = await request("POST", "/manage/finances/transactions", t);
    if (r.status === 201) okTxns++;
    else console.error(`txn ${t.transactionId}: HTTP ${String(r.status)} ${r.text.slice(0, 300)}`);
  }
  for (const g of groups) {
    const r = await request("POST", "/manage/finances/eventGroups", g);
    if (r.status === 201) okGroups++;
    else console.error(`group ${g.FinancialEventGroupId}: HTTP ${String(r.status)} ${r.text.slice(0, 300)}`);
  }

  const released = transactions.filter((t) => t.transactionType === "Shipment" && t.transactionStatus === "RELEASED").length;
  console.log(`${BASE_URL}: ${String(okOrders)}/${String(orders.length)} orders, ${String(okTxns)}/${String(transactions.length)} transactions, ${String(okGroups)}/${String(groups.length)} settlement groups.`);
  console.log(`Shipment transactions RELEASED: ${String(released)} of ${String(orders.length)} orders.`);
  console.log(`Order dates: ${orders[0].createdTime} to ${orders[orders.length - 1].createdTime}`);
  if (okOrders !== orders.length || okTxns !== transactions.length || okGroups !== groups.length) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
