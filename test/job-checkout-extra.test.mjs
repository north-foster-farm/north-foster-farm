// The checkout job's own records beyond the criteria (lib/checkout-job.mjs):
// the order kept in `placing/<key>` and its log line, the jobs' sweep of
// those, and the give-back by tag (lib/balance-spend.mjs).

import assert from "node:assert/strict";
import { it } from "node:test";

import { giveBackTagged } from "../netlify/functions/lib/balance-spend.mjs";
import { attemptsSwept } from "../netlify/functions/lib/checkout-job.mjs";
import {
  DAY, NOW, PAT, PATH, hashOf, heldOn, jobOf, keyOf, order, pausedAt,
  recordOf, reservedOf, send, world,
} from "./job-checkout-kit.mjs";

const capture = (t) => {
  const lines = [];

  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, (...args) => {
      lines.push(args.map(String).join(" "));
    });
  }

  return lines;
};

const events = (lines, event) => lines
  .filter((line) => line.includes(`"${event}"`));

// Pat's order with $10 of gift card money, cut as `pay` is marked
// started: the holds spent, the order kept, the record kept.
const cutAtPay = async (w, key) => {
  const jobs = pausedAt(w.stores.jobs, (method, path, value) =>
    path === PATH(key) && Boolean(value?.steps?.pay?.startedAt), async () => {
    throw new Error("cut");
  });
  const payload = order(key, {
    claimedTotal: 2_000, use: { giftCard: true },
  });

  await send(w, payload, { stores: { ...w.stores, jobs } })
    .catch(() => null);

  return payload;
};

it("`ready` keeps the order in `placing/<key>`, logged with no address,"
  + " and the recorded order takes it away", async (t) => {
  const lines = capture(t);
  const w = await world({ giftCard: 1_000 });
  const key = keyOf(201);
  const payload = await cutAtPay(w, key);
  const placing = await w.stores.orders.get(`placing/${key}`);

  assert.equal(placing.order.id, await reservedOf(w, key));
  assert.equal(placing.attempt, 1);

  const logged = events(lines, "order.placing");

  assert.equal(logged.length, 1);
  assert.ok(!logged[0].includes("@"), logged[0]);

  const again = await send(w, payload);

  assert.equal(again.status, 200, again.text);
  assert.ok(await recordOf(w, key));
  assert.equal(await w.stores.orders.get(`placing/${key}`), null);
});

it("the jobs keep an old `placing/` while its job is open and delete one"
  + " whose job has ended", async () => {
  const w = await world({ giftCard: 1_000 });
  const open = keyOf(202);
  const ended = keyOf(203);

  await cutAtPay(w, open);
  assert.ok(await jobOf(w, open), "its job open");
  await w.stores.orders.set(`placing/${ended}`, {
    at: new Date(Date.now() - 2 * DAY).toISOString(), attempt: 1,
    method: "card", order: { id: "NFF-2610-ENDED1" },
  });

  const gone = await attemptsSwept(w.stores, {
    now: NOW, realNow: new Date(Date.now() + 2 * DAY), olderThan: DAY,
  });

  assert.deepEqual(gone, [`placing/${ended}`]);
  assert.ok(await w.stores.orders.get(`placing/${open}`), "kept");
});

it("a give-back restores only holds tagged with the record's `createdAt`,"
  + " logged with the account masked", async (t) => {
  const lines = capture(t);
  const w = await world({ giftCard: 1_000 });
  const key = keyOf(204);

  await cutAtPay(w, key);

  const id = await reservedOf(w, key);
  const { createdAt } = await jobOf(w, key);
  const hash = hashOf(PAT);

  assert.equal(await heldOn(w, PAT, id), 1_000);
  assert.equal(await giveBackTagged(w.stores, hash, {
    id, tag: "2026-01-01T00:00:00.000Z", now: NOW,
  }), 0, "another record's tag gives nothing back");
  assert.equal(await heldOn(w, PAT, id), 1_000);
  assert.equal(await giveBackTagged(w.stores, hash, {
    id, tag: createdAt, now: NOW,
  }), 1_000);
  assert.equal(await heldOn(w, PAT, id), 0);

  const logged = events(lines, "credit.returned");

  assert.equal(logged.length, 1);
  assert.ok(!logged[0].includes(PAT), logged[0]);
});
