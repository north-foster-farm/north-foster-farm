// `bin/nff migrate scheduled-pickup`: the orders of Stage 1 name a
// scheduled pickup by method `scituate`, or `market` and a `site`; the
// model names one occurrence. The migration rewrites each to
// `{ method: "scheduled", occurrence }`, the date unchanged, and notes
// it in the order's history. It touches neither Square nor money, only
// the fulfilment block, and is safe to run twice: an order already in
// the new shape is left alone. It stops, changing nothing, when an
// order cannot be mapped (a date its site never had).

import terms from "./terms.mjs";
import { modelled } from "../../../assets/scripts/order/lib/dates.mjs";
import { normalizeEmail } from "./auth.mjs";
import { closedBy } from "./closed-address.mjs";
import { resolveLedger } from "./credit.mjs";
import { log } from "./log.mjs";
import { maskEmail } from "./mask.mjs";
import {
  allOrders, amendOrder, getOrder, updateOrder,
} from "./records.mjs";
import { now as clock } from "./clock.mjs";

const OLD = ["scituate", "market"];

// -> { changes: [{ id, from, to }], unmapped: [{ id, reason }] }
export const planMigration = (orders, model = terms) => {
  const changes = [];
  const unmapped = [];

  for (const o of orders) {
    const f = o.fulfilment;

    if (!f || !OLD.includes(f.method)) continue;

    const next = modelled(model, f);

    if (next.occurrence) {
      changes.push({
        id: o.id,
        from: { method: f.method, site: f.site || null, date: f.date },
        to: next.occurrence,
      });
    } else {
      unmapped.push({
        id: o.id,
        reason: `${f.method}${f.site ? ` at "${f.site}"` : ""} on ${
          f.date} matches no occurrence.`,
      });
    }
  }

  return { changes, unmapped };
};

// `backup` is called once, before the first write, and must throw if
// it cannot back up. -> { ok, changes, unmapped, dryRun }
export const migrateScheduledPickup = async (stores, {
  dryRun = false, backup, now = clock(), model = terms,
} = {}) => {
  const orders = await allOrders(stores);
  const { changes, unmapped } = planMigration(orders, model);

  if (unmapped.length) return { ok: false, changes, unmapped, dryRun };
  if (dryRun || !changes.length) return { ok: true, changes, unmapped, dryRun };

  await backup();

  // The snapshot is stale once the backup is done, and saveOrder
  // overwrites the whole record: read each order again right before its
  // write and plan from that.
  const written = [];

  for (const { id } of changes) {
    const order = await getOrder(stores, id);

    if (!order) continue;

    const fresh = planMigration([order], model);

    if (fresh.unmapped.length) {
      return {
        ok: false, changes: written, unmapped: fresh.unmapped, dryRun,
      };
    }

    const [change] = fresh.changes;

    if (!change) continue;

    await updateOrder(stores, id, (fresh) => ({
      ...fresh,
      fulfilment: modelled(model, fresh.fulfilment),
      history: [...(fresh.history || []), {
        at: now.toISOString(),
        event: "fulfilment.migrated",
        from: change.from,
        to: change.to,
      }],
    }));
    written.push(change);
  }

  return { ok: true, changes: written, unmapped, dryRun };
};

// `bin/nff migrate stranded-credit` (docs/resumable-jobs.md, "Merge"):
// an order whose `creditFrom` names a ledger an earlier merge moved or
// deleted, re-addressed to the ledger that holds its spend
// (resolveLedger), so its refund finds it. One write per order, and a
// second run finds nothing to change. An order whose spend no ledger
// holds is never guessed at: it is listed as unresolved and left as it
// is. An order whose account a live rename or merge closes
// (lib/closed-address.mjs) is the move's own `orders` step's to settle:
// it is listed as moving and left as it is (#1044 criterion 22).
// -> { changes: [{ id, from, to }], unresolved: [{ id, from }],
// moving: [{ id }] }
export const migrateStrandedCredit = async (stores, {
  apply = false, by = null, now = clock(),
} = {}) => {
  const changes = [];
  const unresolved = [];
  const moving = [];

  for (const order of await allOrders(stores)) {
    const from = normalizeEmail(order.creditFrom);

    if (!from) continue;
    if (await closedBy(stores, from)
      || await closedBy(stores, order.customer?.email)) {
      moving.push({ id: order.id });
      continue;
    }

    const to = await resolveLedger(stores, order);

    if (!to) unresolved.push({ id: order.id, from });
    else if (to !== from) changes.push({ id: order.id, from, to });
  }
  if (!apply) return { changes, unresolved, moving };

  const written = [];

  for (const change of changes) {
    const saved = await amendOrder(stores, change.id, (order) => (
      normalizeEmail(order.creditFrom) === change.from
        ? { creditFrom: change.to } : null), "credit readdressed", now);

    if (normalizeEmail(saved?.creditFrom) !== change.to) continue;
    log.info({
      event: "order.readdressed", by, id: change.id,
      before: { creditFrom: maskEmail(change.from) },
      after: { creditFrom: maskEmail(change.to) },
    });
    written.push(change);
  }

  return { changes: written, unresolved, moving };
};
