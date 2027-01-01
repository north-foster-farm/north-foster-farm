import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { handle } from "../netlify/functions/account.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import {
  authRecordsFor, indexPrefix, putAuth,
} from "../netlify/functions/lib/auth-records.mjs";
import {
  DELETED_HOUSEHOLD, deleteOldMessages, forgetCustomer, scrubOldOrders,
  scrubOrder, scrubPasses,
} from "../netlify/functions/lib/forget.mjs";
import {
  getPass, issuePass, revokePass, usePass,
} from "../netlify/functions/lib/passes.mjs";
import { SquareError } from "../netlify/functions/lib/square.mjs";
import { forgottenKey, syncAudience } from "../netlify/functions/lib/news.mjs";
import {
  getCustomer, getOrder, ordersFor, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { resendFake } from "./resend-fixture.mjs";

const now = new Date("2026-10-16T13:00:00Z");
const PAT = "pat@example.com";

const order = (id, {
  email = PAT, status = "fulfilled", at = "2026-09-01T12:00:00Z",
} = {}) => ({
  id,
  status,
  submittedAt: at,
  customer: { firstName: "Pat", lastName: "Example", name: "Pat Example",
    email, phone: "4015550100", contact: "text" },
  lines: [{ sku: "EGG", label: "Eggs", qty: 2, unitPrice: 700,
    lineTotal: 1400 }],
  totals: { subtotal: 1400, discountAmount: 0, deliveryFee: 500,
    total: 1900 },
  fulfilment: { method: "delivery", date: "2026-09-03", onfarm: null,
    delivery: { address1: "1 Main St", address2: "Apt 2", town: "Foster",
      state: "RI", zip: "02825", cooler: "Porch", gate: "1234",
      notes: "Dog", zipStatus: "approved" } },
  notes: "Ring twice",
  returns: [{ id: "R1", reason: "Cracked, Pat", skus: ["EGG"],
    status: "refunded" }],
  payments: [{ via: "venmo", amount: 1900, paypalCaptureId: `CAP-${id}`,
    payer: { name: "Pat E", email }, receiptUrl: "https://r/x" }],
  history: [{ at, event: status }],
});

const customer = (email = PAT) => ({
  email, name: "Pat Example", firstName: "Pat", lastName: "Example",
  phone: "4015550100", address: { address1: "1 Main St" },
});

const news = () => {
  const calls = [];

  return {
    calls,
    removeContact: async (email, { apply = false } = {}) => {
      calls.push([email, apply]);

      return "removed";
    },
  };
};

describe("scrubOrder", () => {
  it("keeps a scheduled pickup's occurrence and its moves", () => {
    const o = order("S");

    o.fulfilment = { method: "scheduled", occurrence: "K4Q7-261101",
      date: "2026-11-01" };
    o.history = [{ at: "2026-09-01T12:00:00Z", event: "moved",
      from: "K4Q7-261025", to: "K4Q7-261101", by: "customer" }];

    const s = scrubOrder(o, now);

    assert.equal(s.fulfilment.occurrence, "K4Q7-261101");
    assert.deepEqual(s.history, o.history);
  });

  it("keeps the facts and loses the person", () => {
    const s = scrubOrder(order("A"), now);

    assert.deepEqual(s.customer, { ...DELETED_HOUSEHOLD });
    assert.deepEqual(s.fulfilment.delivery, {
      town: "Foster", state: "RI", zip: "02825", zipStatus: "approved",
    });
    assert.equal(s.notes, "");
    assert.equal(s.returns[0].reason, "");
    assert.deepEqual(s.returns[0].skus, ["EGG"]);
    assert.equal(s.payments[0].payer, undefined);
    assert.equal(s.payments[0].receiptUrl, undefined);
    assert.equal(s.payments[0].amount, 1900);
    assert.deepEqual(s.lines, order("A").lines);
    assert.deepEqual(s.totals, order("A").totals);
    assert.equal(s.submittedAt, order("A").submittedAt);
    assert.equal(s.scrubbedAt, now.toISOString());

    const text = JSON.stringify(s);

    for (const gone of ["Pat", PAT, "4015550100", "Main St", "1234"]) {
      assert.ok(!text.includes(gone), gone);
    }
  });
});

describe("forgetCustomer", () => {
  const seed = async () => {
    const stores = testStores();

    await saveCustomer(stores, customer());
    await saveCustomer(stores, customer("sam@example.com"));
    await saveOrder(stores, order("A"));
    await saveOrder(stores, order("B", { email: "sam@example.com" }));
    await stores.customers.set(`support/${PAT}/s1`, { message: "hi" });
    await stores.customers.set("messages/m1", { email: PAT, text: "hi" });
    await stores.customers.set("messages/m2", { email: "sam@example.com" });
    await putAuth(stores, "unsub/t1", { email: PAT });
    // Change links to and from Pat's address carry it, so both go.
    await putAuth(stores, "token/c1", {
      email: PAT, changeFrom: "sam@example.com", expires: 1,
    });
    await putAuth(stores, "token/c2", {
      email: "new@example.com", changeFrom: PAT, expires: 1,
    });
    await stores.auth.set(`rate/${PAT}`, { times: [1] });
    await stores.auth.set(`rate/join/${PAT}`, { times: [1] });
    await stores.auth.set(`change-rate/${PAT}`, { times: [1] });
    await createSession(stores, PAT, { now });
    await createSession(stores, "sam@example.com", { now });

    return stores;
  };

  // The auth store's prefixes the call listed.
  const listed = (stores) => {
    const prefixes = [];
    const list = stores.auth.list;

    stores.auth.list = (prefix) => {
      prefixes.push(prefix);

      return list(prefix);
    };

    return prefixes;
  };

  it("reads only the customer's index of sign-in records (#508)",
    async () => {
      const stores = await seed();
      const prefixes = listed(stores);
      const r = await forgetCustomer(stores, PAT, {
        apply: true, news: news(), now,
      });

      // Four sign-in records and three rate limits.
      assert.equal(r.authRecords, 7);
      assert.deepEqual(prefixes, [indexPrefix(PAT)]);
      assert.deepEqual(await authRecordsFor(stores, PAT), []);
      assert.equal(await stores.auth.get("token/c1"), null);
      assert.equal(await stores.auth.get("token/c2"), null);
      assert.deepEqual((await authRecordsFor(stores, "sam@example.com"))
        .map((a) => a.key.split("/")[0]), ["session"]);
    });

  // One pass of each kind for Pat, and Sam's, which must not change.
  const passes = async (stores) => {
    const open = await issuePass(stores, { email: PAT, now });
    const used = await issuePass(stores, { email: PAT, now });
    const sams = await issuePass(stores, {
      email: "sam@example.com", now,
    });

    await usePass(stores, used.code, "A", now);

    return { open: open.code, used: used.code, sams: sams.code };
  };

  it("reports and changes nothing on a dry run", async () => {
    const stores = await seed();
    const n = news();
    const r = await forgetCustomer(stores, PAT, { news: n, now });

    assert.deepEqual(r.orders, ["A"]);
    assert.equal(r.contactMessages, 1);
    assert.ok(await getCustomer(stores, PAT));
    assert.equal((await getOrder(stores, "A")).customer.email, PAT);
    assert.deepEqual(n.calls, [[PAT, false]]);
  });

  it("deletes everything that names them and keeps the orders", async () => {
    const stores = await seed();
    const n = news();
    const r = await forgetCustomer(stores, "Pat@Example.com", {
      apply: true, news: n, now,
    });

    assert.equal(r.ok, true);
    assert.equal(await getCustomer(stores, PAT), null);
    assert.deepEqual(await ordersFor(stores, PAT), []);

    const a = await getOrder(stores, "A");

    assert.equal(a.customer.deleted, true);
    assert.equal(a.history.at(-1).event, "details.deleted");
    assert.equal((await stores.orders.list(`by-email/${PAT}/`)).length, 0);
    assert.equal((await stores.orders.list("by-email//")).length, 0);
    assert.equal((await stores.customers.list("support/")).length, 0);
    assert.equal(await stores.customers.get("messages/m1"), null);
    assert.ok(await stores.customers.get("messages/m2"));
    // Sam's session is the only one left.
    assert.equal((await stores.auth.list("session/")).length, 1);
    assert.equal(await stores.auth.get("unsub/t1"), null);
    assert.equal(await stores.auth.get(`rate/${PAT}`), null);
    assert.equal(await stores.auth.get(`rate/join/${PAT}`), null);
    assert.equal(await stores.auth.get(`change-rate/${PAT}`), null);
    assert.ok(await getCustomer(stores, "sam@example.com"));
    assert.equal((await getOrder(stores, "B")).customer.email,
      "sam@example.com");
    assert.deepEqual(n.calls, [[PAT, true]]);
  });

  it("counts their passes on a dry run and leaves them", async () => {
    const stores = await seed();
    const codes = await passes(stores);
    const r = await forgetCustomer(stores, PAT, { news: news(), now });

    assert.equal(r.passes, 2);
    assert.equal((await getPass(stores, codes.open)).email, PAT);
  });

  it("revokes their open passes and scrubs the email off all",
    async () => {
      const stores = await seed();
      const codes = await passes(stores);
      const r = await forgetCustomer(stores, PAT, {
        apply: true, news: news(), now,
      });

      assert.equal(r.passes, 2);

      const open = await getPass(stores, codes.open);
      const used = await getPass(stores, codes.used);

      assert.equal(open.email, null);
      assert.equal(open.revokedAt, now.toISOString());
      assert.equal(used.email, null);
      assert.equal(used.revokedAt, null);
      assert.equal(used.usedBy, "A");
      assert.equal((await getPass(stores, codes.sams)).email,
        "sam@example.com");
    });

  it("keeps a use written between its read and its swap (#301)",
    async () => {
      const stores = await seed();
      const codes = await passes(stores);
      const orders = stores.orders;
      const swap = orders.swap;

      // Another instance uses the open pass while forget is writing it.
      orders.swap = async (...args) => {
        if (args[0] !== `pass/${codes.open}`) return swap(...args);
        orders.swap = swap;
        await usePass(stores, codes.open, "B", now);

        return swap(...args);
      };
      await forgetCustomer(stores, PAT, { apply: true, news: news(), now });

      const open = await getPass(stores, codes.open);

      assert.equal(open.usedBy, "B");
      assert.equal(open.revokedAt, null);
      assert.equal(open.email, null);
    });

  it("waits while an order is still to come", async () => {
    const stores = await seed();

    await saveOrder(stores, order("C", { status: "paid" }));

    const r = await forgetCustomer(stores, PAT, {
      apply: true, news: news(), now,
    });

    assert.equal(r.ok, false);
    assert.equal(r.wait, "open");
    assert.ok(await getCustomer(stores, PAT));
  });

  it("leaves a marker the sync acts on when Resend is down", async () => {
    const stores = await seed();
    const down = {
      removeContact: async () => {
        throw new Error("503");
      },
    };
    const r = await forgetCustomer(stores, PAT, {
      apply: true, news: down, now,
    });

    assert.match(r.resend, /not reached/);
    assert.ok(await stores.customers.get(forgottenKey(PAT)));

    const { calls, contacts, fetchImpl } = resendFake([PAT]);
    const report = await syncAudience(stores, {
      env: { RESEND_AUDIENCE_ID: "aud", RESEND_API_KEY: "k" },
      fetchImpl, now, pace: 0,
    });

    assert.deepEqual(report.forgotten, [PAT]);
    assert.deepEqual(report.imported, []);
    assert.ok(calls.some((c) => c.method === "DELETE"));
    assert.deepEqual(contacts, []);
    assert.equal(await getCustomer(stores, PAT), null);
    assert.equal(await stores.customers.get(forgottenKey(PAT)), null);
  });
});

// D-189 (#267): "Delete my details" also deletes the Square customer
// profile, found only through the customerId the customer's own orders
// recorded, never by name or email.
describe("forgetCustomer and the Square profile", () => {
  const withSquare = (id, customerId, extra) => ({
    ...order(id, extra),
    square: { squareOrderId: `SQ-${id}`, customerId },
  });
  const squareSpy = ({ fail = false } = {}) => {
    const deleted = [];

    return {
      deleted,
      deleteCustomer: async (id) => {
        if (fail) {
          throw new SquareError("Square 503 on /v2/customers",
            { status: 503, retryable: true });
        }
        deleted.push(id);

        return { deleted: true };
      },
    };
  };
  const seed = async () => {
    const stores = testStores();

    await saveCustomer(stores, customer());
    await saveCustomer(stores, customer("sam@example.com"));
    await saveOrder(stores, withSquare("A", "CUST-PAT"));
    await saveOrder(stores, withSquare("A2", "CUST-PAT"));
    await saveOrder(stores, withSquare("B", "CUST-SAM",
      { email: "sam@example.com" }));

    return stores;
  };

  it("counts the profiles on a dry run and deletes none", async () => {
    const stores = await seed();
    const square = squareSpy();
    const r = await forgetCustomer(stores, PAT, {
      news: news(), now, square,
    });

    assert.equal(r.squareProfiles, 1);
    assert.deepEqual(square.deleted, []);
  });

  it("deletes each profile its own orders name, once, and no other",
    async () => {
      const stores = await seed();
      const square = squareSpy();
      const r = await forgetCustomer(stores, PAT, {
        apply: true, news: news(), now, square,
      });

      assert.equal(r.ok, true);
      assert.deepEqual(square.deleted, ["CUST-PAT"]);
      assert.equal(await getCustomer(stores, PAT), null);
      assert.equal((await getOrder(stores, "A")).customer.deleted, true);
      assert.ok(await getCustomer(stores, "sam@example.com"));
    });

  it("changes nothing here when Square cannot be reached", async () => {
    const stores = await seed();
    const r = await forgetCustomer(stores, PAT, {
      apply: true, news: news(), now, square: squareSpy({ fail: true }),
    });

    assert.equal(r.ok, false);
    // James's final message (2026-12-15, #1044), never edited.
    assert.equal(r.message, "There was a problem deleting your account. " +
      "The NFF team has been notified, and your request will be handled " +
      "as soon as possible. You'll receive one final email from us " +
      "confirming that your account has been deleted. If you have " +
      "questions in the meantime, get in touch.");
    assert.ok(await getCustomer(stores, PAT));
    assert.equal((await getOrder(stores, "A")).customer.email, PAT);
  });

  it("never calls Square for a customer whose orders name no profile",
    async () => {
      const stores = testStores();
      const square = squareSpy({ fail: true });

      await saveCustomer(stores, customer());
      await saveOrder(stores, order("A"));

      const r = await forgetCustomer(stores, PAT, {
        apply: true, news: news(), now, square,
      });

      assert.equal(r.ok, true);
      assert.equal(r.squareProfiles, 0);
    });
});

describe("deleteOldMessages", () => {
  it("deletes messages and support notes over seven years old", async () => {
    const stores = testStores();

    await stores.customers.set("messages/old", {
      email: PAT, at: "2019-10-15T12:00:00Z" });
    await stores.customers.set("messages/new", {
      email: PAT, at: "2019-10-17T12:00:00Z" });
    await stores.customers.set(`support/${PAT}/old`, {
      at: "2019-10-01T12:00:00Z" });
    await stores.customers.set(`support/${PAT}/new`, {
      at: "2026-10-01T12:00:00Z" });
    await stores.customers.set(`support/${PAT}/undated`, { message: "hi" });

    assert.deepEqual(await deleteOldMessages(stores, now),
      ["messages/old", `support/${PAT}/old`]);
    assert.deepEqual(await deleteOldMessages(stores, now), []);
    assert.ok(await stores.customers.get("messages/new"));
    assert.ok(await stores.customers.get(`support/${PAT}/new`));
    assert.ok(await stores.customers.get(`support/${PAT}/undated`));
  });
});

describe("scrubPasses", () => {
  it("scrubs the email off used, revoked and expired passes only",
    async () => {
      const stores = testStores();
      const email = PAT;
      const open = await issuePass(stores, { email, now });
      const used = await issuePass(stores, { email, now });
      const revoked = await issuePass(stores, { email, now });
      const expired = await issuePass(stores, { email, days: 1, now });
      const standing = await issuePass(stores, {
        email, days: null, standing: true, now,
      });
      const anyone = await issuePass(stores, { now });
      const later = new Date(now.getTime() + 2 * 86_400_000);

      await usePass(stores, used.code, "A", now);
      await revokePass(stores, revoked.code, now);

      assert.deepEqual(await scrubPasses(stores, later),
        [expired.code, revoked.code, used.code].sort());
      assert.deepEqual(await scrubPasses(stores, later), []);
      assert.equal((await getPass(stores, used.code)).email, null);
      assert.equal((await getPass(stores, used.code)).usedBy, "A");
      assert.equal((await getPass(stores, revoked.code)).email, null);
      assert.equal((await getPass(stores, expired.code)).email, null);
      assert.equal((await getPass(stores, open.code)).email, email);
      assert.equal((await getPass(stores, standing.code)).email, email);
      assert.equal((await getPass(stores, anyone.code)).email, null);
    });
});

describe("scrubOldOrders", () => {
  it("scrubs orders placed more than seven years ago, once", async () => {
    const stores = testStores();

    await saveOrder(stores, order("OLD", { at: "2019-10-15T12:00:00Z" }));
    await saveOrder(stores, order("NEW", { at: "2019-10-17T12:00:00Z" }));

    assert.deepEqual(await scrubOldOrders(stores, now), ["OLD"]);
    assert.deepEqual(await scrubOldOrders(stores, now), []);
    assert.equal((await getOrder(stores, "OLD")).customer.deleted, true);
    assert.equal((await getOrder(stores, "NEW")).customer.email, PAT);
    assert.deepEqual((await ordersFor(stores, PAT)).map((o) => o.id),
      ["NEW"]);
  });
});

describe("POST /api/account/delete", () => {
  const req = (body, cookie) => new Request("https://x/api/account/delete", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "sec-fetch-site": "same-origin",
      cookie: `nff_session=${cookie}`,
    },
    body: JSON.stringify(body),
  });

  it("needs the account's email, then deletes and signs out", async () => {
    const stores = testStores();

    await saveCustomer(stores, customer());

    const session = await createSession(stores, PAT, { now });
    const opts = { stores, now, env: {}, news: news() };

    for (const body of [{}, { confirm: true }, { email: "" },
      { email: "someone@else.test" }]) {
      const refused = await handle(req(body, session.id), opts);

      assert.equal(refused.status, 422, JSON.stringify(body));
      assert.match((await refused.json()).errors.email, /isn't the email/);
    }
    assert.ok(await getCustomer(stores, PAT));

    const typed = `  ${PAT.toUpperCase()} `;
    const res = await handle(req({ email: typed }, session.id), opts);

    assert.equal(res.status, 200);
    assert.equal(res.headers.getSetCookie().length, 2);
    assert.equal(await getCustomer(stores, PAT), null);
  });

  it("says why it must wait", async () => {
    const stores = testStores();

    await saveCustomer(stores, customer());
    await saveOrder(stores, order("C", { status: "paid" }));

    const session = await createSession(stores, PAT, { now });
    const res = await handle(req({ email: PAT }, session.id), {
      stores, now, env: {}, news: news(),
    });

    assert.equal(res.status, 409);
    assert.match((await res.json()).message, /order in progress/);
  });
});
