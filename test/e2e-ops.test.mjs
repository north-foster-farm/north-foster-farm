// The back-office ops the end-to-end suite added for #455, #456 and
// #461 (lib/e2e.mjs): each is one farm action or job run, scoped to
// what the suite made, so shared staging data keeps its state. Also
// the pass ops for #182's staging check.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runOp } from "../netlify/functions/lib/e2e.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { getPass, passKey } from "../netlify/functions/lib/passes.mjs";
import { tellDuePerks } from "../netlify/functions/lib/perk-notice.mjs";
import {
  getCustomer, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const env = {
  SITE_URL: "https://staging.example.test", MAIL_DRIVER: "outbox",
  SQUARE_ENV: "fake",
};

const subjects = async (stores) => (await runOp(stores, {
  op: "outboxList",
}, env)).body.messages.map((m) => `${m.to} ${m.subject}`);

describe("the quiet-account ops", () => {
  it("seeds a customer last seen years ago, and refuses a second seed",
    async (t) => {
      t.mock.timers.enable({
        apis: ["Date"], now: Date.parse("2026-06-15T12:00:00Z"),
      });

      const stores = testStores();
      const made = await runOp(stores, {
        op: "customerSeedQuiet", email: "Old@Example.com", years: 3,
      }, env);

      assert.equal(made.status, 200);
      assert.equal(made.body.customer.email, "old@example.com");
      assert.equal(made.body.customer.marketing, true);
      assert.ok(made.body.customer.createdAt <= "2023-06-15T12:00:00.000Z",
        "at least three years before now");

      const twice = await runOp(stores, {
        op: "customerSeedQuiet", email: "old@example.com",
      }, env);

      assert.equal(twice.status, 400);
    });

  it("notices only the address it names, and only once", async () => {
    const stores = testStores();

    for (const email of ["a@example.com", "b@example.com"]) {
      await runOp(stores, { op: "customerSeedQuiet", email }, env);
    }

    const first = await runOp(stores, {
      op: "quietRun", email: "a@example.com",
    }, env);

    assert.deepEqual(first.body.report.noticed, ["a@example.com"]);
    assert.deepEqual(await subjects(stores),
      ["a@example.com Your account is still here"]);
    assert.equal((await getCustomer(stores, "a@example.com")).marketing,
      false);
    assert.equal((await getCustomer(stores, "b@example.com")).marketing,
      true, "the other quiet account is left alone");

    const again = await runOp(stores, {
      op: "quietRun", email: "a@example.com",
    }, env);

    assert.deepEqual(again.body.report.noticed, []);
  });
});

describe("the jobs op", () => {
  it("wants a time near now and the orders to work", async () => {
    const stores = testStores();
    const bad = (body) => runOp(stores, { op: "jobsRun", ...body }, env);

    assert.equal((await bad({ orders: ["NFF-1"] })).status, 400);
    assert.equal((await bad({ at: "nonsense", orders: ["NFF-1"] })).status,
      400);
    assert.equal((await bad({
      at: "2001-01-01T00:00:00Z", orders: ["NFF-1"],
    })).status, 400);
    assert.equal((await bad({
      at: new Date().toISOString(),
    })).status, 400);
    assert.equal((await bad({
      at: new Date().toISOString(), orders: [],
    })).status, 400);
  });

  it("runs as of the time given, for the named orders alone", async () => {
    const stores = testStores();
    const res = await runOp(stores, {
      op: "jobsRun", at: new Date().toISOString(), orders: ["NFF-0000-AAAA"],
    }, env);

    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body.report).sort(),
      ["closed", "deliveryReminded", "errors", "missedTold"]);
    assert.deepEqual(res.body.report.errors, []);
  });
});

describe("the order ops", () => {
  it("answer 404 for an order that does not exist", async () => {
    const stores = testStores();

    for (const op of ["orderFulfil", "squareOrder"]) {
      const res = await runOp(stores, { op, id: "NFF-0000-AAAA" }, env);

      assert.equal(res.status, 404, op);
    }

    const miss = await runOp(stores, {
      op: "orderAttempt", id: "NFF-0000-AAAA", cause: "weather",
    }, env);

    assert.equal(miss.status, 404);
  });

  it("decide an address only for a customer who has one", async () => {
    const stores = testStores();

    await saveCustomer(stores, {
      email: "pat@example.com", firstName: "Pat", address: null,
    });

    const none = await runOp(stores, {
      op: "addressDecide", email: "pat@example.com", decision: "approved",
    }, env);

    assert.equal(none.status, 400);

    await saveCustomer(stores, {
      email: "pat@example.com", firstName: "Pat",
      address: { address1: "1 Main", town: "Foster", zip: "02860",
        status: "pending" },
    });

    const yes = await runOp(stores, {
      op: "addressDecide", email: "pat@example.com", decision: "approved",
    }, env);

    assert.equal(yes.status, 200);
    assert.equal(yes.body.customer.address.status, "approved");
  });

  it("ask an address to confirm, which joins the list only on confirming",
    async () => {
      const stores = testStores();
      const res = await runOp(stores, {
        op: "newsSubscribeRequest", email: "lee@example.com",
      }, env);

      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { ok: true, email: "lee@example.com" });
      assert.equal(await getCustomer(stores, "lee@example.com"), null,
        "not on the list until the link is followed");
    });
});

describe("the pass ops (#182)", () => {
  it("issue a single-use pass for a day, and delete it", async () => {
    const stores = testStores();
    const issued = await runOp(stores, {
      op: "passIssue", email: "pat@example.com", waiveFee: true,
    }, env);

    assert.equal(issued.status, 200);
    assert.match(issued.body.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const pass = await getPass(stores, issued.body.code);

    assert.equal(pass.email, "pat@example.com");
    assert.equal(pass.standing, false);
    assert.deepEqual(pass.lifts, ["minimum", "fee"]);
    assert.ok(pass.expiresAt);

    const plain = await runOp(stores, { op: "passIssue" }, env);

    assert.deepEqual((await getPass(stores, plain.body.code)).lifts,
      ["minimum"]);

    assert.equal((await runOp(stores, {
      op: "passDelete", code: issued.body.code,
    }, env)).status, 200);
    assert.equal(await stores.orders.get(passKey(issued.body.code)), null);
    assert.equal((await runOp(stores, { op: "passDelete" }, env)).status,
      400);
  });
});

describe("the perk ops (#521)", () => {
  const capture = (t) => {
    const lines = [];

    for (const level of ["log", "info", "warn", "error"]) {
      t.mock.method(console, level, (...args) => {
        lines.push(args.map(String).join(" "));
      });
    }

    return lines;
  };
  const logged = (lines, event) => lines
    .filter((l) => l.includes(event)).map((l) => JSON.parse(l));

  it("add a perk, logged with the address masked and the suite as who",
    async (t) => {
      const lines = capture(t);
      const stores = testStores();
      const res = await runOp(stores, {
        op: "perksAdd", email: "Pat@Example.com", type: "free-delivery",
        end: "2027-12-31",
      }, env);

      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.record, maskEmail("pat@example.com"));
      assert.equal(res.body.perk.type, "free-delivery");
      assert.equal(res.body.perk.end, "2027-12-31");
      assert.equal(res.body.perk.setBy, "e2e");
      assert.deepEqual(
        (await getCustomer(stores, "pat@example.com")).perks.map((p) => p.type),
        ["free-delivery"]);

      const [line] = logged(lines, "perk.added");

      assert.equal(line.by, "e2e");
      assert.equal(line.record, maskEmail("pat@example.com"));
      assert.deepEqual(line.after, ["free-delivery"]);
      assert.doesNotMatch(JSON.stringify(lines), /pat@example\.com/i);
    });

  it("add a perk that opens no perk email, so no jobs run mails the "
    + "suite (#1099)", async (t) => {
    capture(t);

    const stores = testStores();
    const sent = [];

    await runOp(stores, {
      op: "perksAdd", email: "pat@example.com", type: "friends",
    }, env);
    assert.equal((await getCustomer(stores, "pat@example.com")).perkNotice,
      undefined);
    assert.equal(await tellDuePerks(stores, {
      now: new Date(Date.now() + 60 * 60_000), env,
      mail: async (m) => sent.push(m),
    }), 0);
    assert.deepEqual(sent, []);
  });

  it("remove a perk, logged the same way", async (t) => {
    const lines = capture(t);
    const stores = testStores();

    await runOp(stores, {
      op: "perksAdd", email: "pat@example.com", type: "friends",
    }, env);

    const res = await runOp(stores, {
      op: "perksRemove", email: "pat@example.com", type: "friends",
    }, env);

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.perk.removedBy, "e2e");

    const [line] = logged(lines, "perk.removed");

    assert.equal(line.by, "e2e");
    assert.equal(line.record, maskEmail("pat@example.com"));
    assert.deepEqual(line.before, ["friends"]);
    assert.deepEqual(line.after, []);
    assert.doesNotMatch(JSON.stringify(lines), /pat@example\.com/i);
  });

  it("never set the family perk, and refuse what the CLI refuses",
    async (t) => {
      capture(t);

      const stores = testStores();
      const family = await runOp(stores, {
        op: "perksAdd", email: "pat@example.com", type: "family",
      }, env);

      assert.equal(family.status, 400);
      assert.equal(await getCustomer(stores, "pat@example.com"), null);
      assert.equal((await runOp(stores, {
        op: "perksAdd", email: "pat@example.com", type: "nope",
      }, env)).status, 400);
      assert.equal((await runOp(stores, {
        op: "perksAdd", type: "friends",
      }, env)).status, 400);
      assert.equal((await runOp(stores, {
        op: "perksRemove", email: "pat@example.com", type: "friends",
      }, env)).status, 404, "no such customer");
    });
});

describe("an op's error", () => {
  it("carries Square's own words when Square refused", async () => {
    const stores = testStores();
    const { SquareError } = await import(
      "../netlify/functions/lib/square.mjs");
    const { OPS } = await import("../netlify/functions/lib/e2e.mjs");
    const was = OPS.orderDelete;

    OPS.orderDelete = async () => {
      throw new SquareError("Square 400 on /v2/refunds", {
        detail: [{
          category: "INVALID_REQUEST_ERROR", code: "BAD_REQUEST",
          detail: "Refund is not allowed yet.",
        }],
      });
    };
    try {
      const res = await runOp(stores, { op: "orderDelete", id: "x" }, env);

      assert.equal(res.status, 400);
      assert.equal(res.body.error, "Square 400 on /v2/refunds " +
        "(INVALID_REQUEST_ERROR BAD_REQUEST Refund is not allowed yet.)");
    } finally {
      OPS.orderDelete = was;
    }
  });
});
