// The implementer's own tests for phase 3 of #1044 (the rename on the
// job base): the shared move pieces of lib/account-move.mjs and
// lib/credit.mjs, and the rename's log line. The criteria are
// test/job-rename.test.mjs and test/job-rename-2.test.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  authCounts, moveLateAuth, outsideStep, readdressOrders,
} from "../netlify/functions/lib/account-move.mjs";
import { putAuth } from "../netlify/functions/lib/auth-records.mjs";
import {
  copyLedger, dropMovedLedger, getLedger,
} from "../netlify/functions/lib/credit.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  createCustomer, getCustomer, getOrder, ordersFor, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { logsOf } from "./giftcard-sales.mjs";
import {
  NEW, NOW, OLD, ORDER, asFarm, world,
} from "./job-rename-kit.mjs";

test("a finished rename logs one customer.renamed line, its addresses " +
  "masked", async (t) => {
  const lines = logsOf(t);
  const w = await world(t);

  assert.equal((await asFarm(w)).error, undefined, "renamed");

  const renamed = lines.filter((l) => l.includes("\"customer.renamed\""));

  assert.equal(renamed.length, 1);

  const line = JSON.parse(renamed[0]);

  assert.equal(line.by, "farmhand");
  assert.equal(line.record, maskEmail(OLD));
  assert.equal(line.target, maskEmail(NEW));
  assert.equal(line.orders, 1);
  assert.ok(!renamed[0].includes(OLD) && !renamed[0].includes(NEW));
});

test("an order changed before its index was written is indexed under " +
  "the new address on the rerun", async (t) => {
  logsOf(t);

  const w = await world(t);
  const order = await getOrder(w.stores, ORDER);

  // The change landed, its index under the new address did not.
  await w.stores.orders.set(`order/${ORDER}`, {
    ...order, customer: { ...order.customer, email: NEW },
  });
  await readdressOrders(w.stores, OLD, NEW, {
    orders: await ordersFor(w.stores, OLD), event: "email changed",
    now: NOW,
  });

  assert.deepEqual((await ordersFor(w.stores, NEW)).map((o) => o.id),
    [ORDER]);
  assert.deepEqual(await ordersFor(w.stores, OLD), []);
});

test("a ledger not frozen toward the address is neither copied nor " +
  "dropped", async (t) => {
  logsOf(t);

  const w = await world(t);
  const before = await getLedger(w.stores, OLD);

  assert.equal(await copyLedger(w.stores, OLD, NEW, { now: NOW }), 0);
  await dropMovedLedger(w.stores, OLD, NEW);
  assert.deepEqual(await getLedger(w.stores, OLD), before);
  assert.deepEqual((await getLedger(w.stores, NEW)).entries, []);
});

test("authCounts counts sessions, sign-in links and repointed links",
  () => {
    assert.deepEqual(authCounts([
      { key: "session/a" }, { key: "session/b" }, { key: "token/c" },
      { key: "unsub/d" }, { key: "news/e" }, { key: "other/f" },
    ]), { sessionsEnded: 2, signInLinksVoided: 1, linksRepointed: 2 });
  });

test("an outside step's error keeps its words out of the state", async () => {
  const step = outsideStep("resend", async () => {
    throw new Error(`Resend refused ${OLD}`);
  });
  const answer = await step.run({ state: { missed: ["square"] } });

  assert.deepEqual(answer.out, {
    resend: "not reached", missed: ["square", "resend"],
  });
  assert.equal(answer.hand.resend, `not reached: Resend refused ${OLD}`);
  assert.equal(step.outside, true);
});

test("an outside step's answer goes to the caller alone", async () => {
  const step = outsideStep("square", async () => ["id-1"]);
  const answer = await step.run({ state: {} });

  assert.equal(answer.out, undefined);
  assert.deepEqual(answer.hand, { square: ["id-1"] });
});

test("orders run twice are changed once", async (t) => {
  logsOf(t);

  const w = await world(t);
  const order = await getOrder(w.stores, ORDER);

  await saveOrder(w.stores, order, NOW);
  await readdressOrders(w.stores, OLD, NEW, {
    orders: await ordersFor(w.stores, OLD), event: "email changed",
    now: NOW,
  });
  await readdressOrders(w.stores, OLD, NEW, {
    orders: await ordersFor(w.stores, OLD), event: "email changed",
    now: NOW,
  });

  const after = await getOrder(w.stores, ORDER);

  assert.equal(after.customer.email, NEW);
  assert.equal(after.history.filter((h) => h.event === "email changed")
    .length, 1, "changed once");
});

test("createCustomer writes only where no record stands", async () => {
  const stores = testStores();

  assert.ok(await createCustomer(stores, { email: NEW, name: "Pat" }));
  assert.equal(await createCustomer(stores, { email: NEW, name: "Sam" }),
    null);
  assert.equal((await getCustomer(stores, NEW)).name, "Pat");
});

test("moveLateAuth moves the sessions and links made by its time, " +
  "and leaves later ones", async () => {
  const stores = testStores();
  const at = (minutes) => new Date(NOW.getTime() + minutes * 60_000)
    .toISOString();

  await putAuth(stores, "session/early", { email: OLD, createdAt: at(1) });
  await putAuth(stores, "token/early", { email: OLD, createdAt: at(2) });
  await putAuth(stores, "session/late", { email: OLD, createdAt: at(9) });
  await putAuth(stores, "unsub/u1", { email: OLD, createdAt: at(1) });
  await putAuth(stores, "unsub/late", { email: OLD, createdAt: at(9) });

  assert.equal(await moveLateAuth(stores, OLD, NEW, at(5)), 3);
  assert.equal((await stores.auth.get("session/early")).email, NEW);
  assert.equal((await stores.auth.get("token/early")).email, NEW);
  assert.equal((await stores.auth.get("session/late")).email, OLD);
  assert.equal((await stores.auth.get("unsub/u1")).email, NEW);
  assert.equal((await stores.auth.get("unsub/late")).email, OLD);
});
