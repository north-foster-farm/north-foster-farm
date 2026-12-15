// The implementer's own tests for the change that dropped the store
// credit expiry (2026-12-15), for what the criteria tests in
// no-expiry.test.mjs do not reach: a spend keeps the ledger's order,
// and a hold trimmed back gives back the newest grant first.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as credit from "../netlify/functions/lib/credit.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const PAT = "pat@example.com";
const grant = (id, amount, grantedAt) => ({
  id, amount, from: { group: "vff", round: id, kind: "share" },
  grantedAt, expiresAt: null, spent: [],
});
const seed = (stores) => stores.customers.set(credit.creditKey(PAT), {
  email: PAT,
  entries: [
    grant("newer", 500, "2026-11-01T14:00:00.000Z"),
    grant("older", 500, "2026-06-01T14:00:00.000Z"),
  ],
});
const spentOn = (ledger) => Object.fromEntries(ledger.entries
  .map((e) => [e.id, credit.spentOf(e)]));

describe("spending store credit oldest first", () => {
  it("keeps the ledger's order", async () => {
    const stores = testStores();

    await seed(stores);

    const ledger = await credit.spendCredit(stores, PAT, {
      orderId: "NFF-2612-AAAA", amount: 700,
      now: new Date("2026-12-15T14:00:00Z"),
    });

    assert.deepEqual(ledger.entries.map((e) => e.id), ["newer", "older"]);
    assert.deepEqual(spentOn(ledger), { newer: 200, older: 500 });
  });

  it("gives back the newest grant first when a hold shrinks", async () => {
    const stores = testStores();
    const now = new Date("2026-12-15T14:00:00Z");

    await seed(stores);
    await credit.spendCredit(stores, PAT, {
      orderId: "NFF-2612-BBBB", amount: 700, now,
    });

    const ledger = await credit.spendCredit(stores, PAT, {
      orderId: "NFF-2612-BBBB", amount: 400, now,
    });

    assert.deepEqual(spentOn(ledger), { newer: 0, older: 400 });
  });
});
