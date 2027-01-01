// Criteria tests for phase 3 of #1044, round 3, part two: the email
// change and the farm's rename on the job base (docs/resumable-jobs.md,
// "Email change and the farm's rename"), as the section stands from
// 2026-12-16: criterion 20's amendment (a cleared mark's own alert),
// 25's extension (every alert's masks, `stuck` and `tries` included),
// 30 to 33, and guards on 10, 11 and 16 for the mutants QA's second
// look left alive.
// Criteria 2 to 29 are test/job-rename.test.mjs to -5, whose headers
// name the seams.
//
// Written from the document by an agent that does not build it. What
// each test expects is the contract. The seams, beyond the document's
// words and those files':
// - The standard mask is lib/mask.mjs `maskEmail`: each part's first
//   and last three characters.
// - A rename the jobs cannot finish by themselves is stuck: its new
//   record stands and the old one is gone before `drop-record` began.
//   Every write to the orders store refused makes `orders` fail on
//   every try.
// - The bands of criterion 30 are read from the stores: the old ledger
//   frozen or the new one marked `movingFrom`, between `freeze` and
//   `drop-ledger`; the old ledger standing unfrozen, before; gone,
//   after. A spend is POST /api/orders with `use`, from a session at
//   the new address; the customer's claim is POST
//   /api/gift-cards/redeem, the farm's lib/giftcard-claims.mjs
//   `claimCard`. "Nothing waits" is the order handler's `sleep` never
//   called.
// - A Venmo payment is POST /api/orders `create` then `capture`, on the
//   recorded PayPal fake of test/job-checkout-kit.mjs. A cart is saved
//   by PUT /api/account/cart.
// - A write in flight on the old record (criterion 32) is made straight
//   to the store, past any check, as one already past its check would.
// - A scheduled card is bought through POST /api/orders with an emailed
//   line's `on`, and sent by the jobs run at 8 AM on that day. A window
//   held past the send day is a rename parked `move-refused`.
// - The `stuck` guide's command is bin/jobs.mjs `jobsCommand`, which
//   `bin/nff jobs` runs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { jobsCommand } from "../bin/jobs.mjs";
import { handle as account } from "../netlify/functions/account.mjs";
import { handle as giftCards } from "../netlify/functions/gift-cards.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import {
  CREDIT, GIFT_CARD, creditKey, getLedger, heldBalance,
} from "../netlify/functions/lib/credit.mjs";
import { claimCard } from "../netlify/functions/lib/giftcard-claims.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  customerKey, getCustomer, getOrder, ordersFor, saveCheckout, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { setCount } from "../netlify/functions/lib/stock.mjs";
import { cardMails, numbersIn, quiet } from "./giftcard-sales.mjs";
import { at, emailed } from "./giftcard-world.mjs";
import {
  SKU, STOCK, VENMO, captureOf, order, world as checkoutWorld,
} from "./job-checkout-kit.mjs";
import { faultyStore } from "./job-kit.mjs";
import {
  ENV, HELD, HOUR, MINUTE, NEW, NOW, OLD, ORDER, OTHER, THIRD, accountAt,
  addressed, alertsOf, asFarm, balances, bandOf, closedNow, holdsNone,
  inEachWindow, jobsAt, keyOf, later, markedBefore, orderAt, pathOf,
  placeAt, realCommands, recordOf, textOf, world,
} from "./job-rename-kit.mjs";
import { cutAt, takenOverAt } from "./job-steps.mjs";

const NONE = { credit: 0, giftCard: 0 };
const CARD_CENTS = 5_000;
// Today's MOVING words: a spend (lib/balance-spend.mjs), and the card's
// own form (POST /api/gift-cards/redeem).
const SPEND_MOVING = "We're moving your credit to your new email " +
  "address, so we couldn't use it just now. Try again in a minute.";
const CLAIM_MOVING = "We're moving your credit to your new email " +
  "address, so we couldn't add the card just now. Try again in a minute.";
const takenWords = (email) => `${email} already has an account. ` +
  "Nothing changed.";
const venmoWords = (email) => `A Venmo payment from ${email} is under ` +
  "way. Try again once it has finished or lapsed (a day at most). " +
  "Nothing changed.";

// Each run of `text` that is `email` with some characters starred.
const MASKED = /[^\s()<>"',;]*\*[^\s()<>"',;]*/g;
const masksOf = (text, email) => [...String(text).matchAll(MASKED)]
  .map(([run]) => run.replace(/[.:]+$/, ""))
  .filter((run) => run.length === email.length
    && [...run].every((c, i) => c === "*" || c === email[i]));

// `text` names `email` masked, and every mask of it is the standard
// one, made once. OLD and NEW are long enough that masking twice
// differs: maskText over pat****ing@exa*****com masks "ing@exa" again,
// giving pat*******@********com.
const maskedOnce = (text, email, what) => {
  const masks = masksOf(text, email);

  assert.ok(masks.length > 0, `${what}: names ${maskEmail(email)}`);
  assert.deepEqual([...new Set(masks)], [maskEmail(email)],
    `${what}: masked once, in the standard form`);
};

// The guide of an alert: its "What to do".
const guideOf = (text) => {
  const from = text.indexOf("What to do");

  return from < 0 ? text : text.slice(from, text.indexOf("Open the", from));
};

const commandsIn = (text, what) => {
  const known = realCommands();

  for (const [, command] of text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)) {
    assert.ok(known.has(command), `${what}: bin/nff ${command} is real`);
  }
};

// The one alert of `kind`, held to criterion 25 for the addresses its
// records still hold (`named`). -> its guide
const heldTo25 = (w, kind, named) => {
  const alerts = alertsOf(w, kind);

  assert.equal(alerts.length, 1, `${kind}: one alert`);

  const text = textOf(alerts[0]);

  assert.ok(text.includes(keyOf(OLD)), `${kind}: names the job's key`);
  for (const email of named) maskedOnce(text, email, kind);
  holdsNone(text, [OLD, NEW, OTHER], kind);
  commandsIn(text, kind);

  return guideOf(text);
};

test("20, amended. A mark whose old record is gone has no job and no " +
  "key: the jobs clear it and raise one `rename.mark_cleared` alert, " +
  "whose guide needs no key and names only real commands.", async (t) => {
  quiet(t);

  const w = await world(t);

  await markedBefore(w, "gone");
  await jobsAt(w, later(20 * MINUTE));
  await jobsAt(w, later(2 * HOUR));

  const alerts = alertsOf(w, "rename.mark_cleared");

  assert.equal(alerts.length, 1, "one alert");
  assert.deepEqual(alertsOf(w, "job.rename.stale-mark"), [],
    "not the park's alert");
  assert.equal((await getCustomer(w.stores, NEW))?.renamedFrom, undefined,
    "the mark cleared");

  const text = textOf(alerts[0]);
  const guide = guideOf(text);

  maskedOnce(text, NEW, "mark_cleared");
  holdsNone(text, [OLD, NEW], "mark_cleared");
  commandsIn(text, "mark_cleared");
  assert.match(guide, /bin\/nff customers list/, "find the account");
  assert.match(guide, /Resend/, "Resend by hand");
  assert.match(guide, /Square/, "Square by hand");
  assert.doesNotMatch(guide, /<key>|jobs (resume|drop) rename/,
    "no command that needs a key");
  assert.ok(!guide.includes(keyOf(OLD)), "no key in the guide");
});

// The jobs run on `stores` at `when`.
const jobsOn = (w, stores, when) => {
  w.time(when);

  return runJobs(stores, { now: when, realNow: when, env: ENV,
    mail: w.box.mail });
};

test("25, extended. Each alert of the rename, `stuck` and `tries` " +
  "included, masks each address exactly once in the standard form, and " +
  "`stuck` and `tries` give `bin/nff jobs resume rename <key>`, never " +
  "`customers rename <old> <new>`.", async (t) => {
  await t.test("tries", async (s) => {
    quiet(s);

    const w = await world(s);
    const broken = {
      ...w.stores, orders: faultyStore(w.stores.orders, () => "throw"),
    };

    await asFarm(w, { stores: broken });
    for (let n = 1; n <= 8 && !recordOf(w.stores)?.parked; n += 1) {
      await jobsOn(w, broken, later(n * 15 * MINUTE));
    }
    assert.equal(recordOf(w.stores)?.parked?.reason, "tries", "parked");

    const guide = heldTo25(w, "job.rename.tries", [OLD, NEW]);

    assert.match(guide, /bin\/nff jobs resume rename/);
    assert.doesNotMatch(guide, /customers rename/, "no full address needed");
  });

  await t.test("stuck", async (s) => {
    quiet(s);

    const w = await world(s);

    await asFarm(w, { stores: cutAt(w.stores, pathOf(), "cart", "throw") });
    // The old record lost before `drop-record` began: nothing on record
    // lets the jobs finish, and the alert can read NEW alone.
    await w.stores.customers.delete(customerKey(OLD));
    await jobsAt(w, later(2 * HOUR));

    const guide = heldTo25(w, "job.rename.stuck", [NEW]);

    assert.match(guide, /bin\/nff jobs resume rename/);
    assert.doesNotMatch(guide, /customers rename/, "no full address needed");

    // The guide's command, with the key alone.
    const lines = [];
    const ran = await jobsCommand("resume", ["rename", keyOf(OLD)], {
      stores: w.stores, out: (line) => lines.push(String(line)),
      clock: () => later(3 * HOUR), now: later(3 * HOUR), by: "farmhand",
      env: ENV, mail: w.box.mail, confirm: async () => true,
    }).then(() => null, (error) => error);

    assert.equal(ran, null, `resume runs: ${ran?.message}`);
    assert.ok(recordOf(w.stores)?.end, "the job ended");
    assert.equal((await getCustomer(w.stores, NEW))?.avatar, "chick",
      "Pat's account at NEW");
    assert.deepEqual(await balances(w.stores, NEW), HELD, "NEW to the cent");
    assert.deepEqual(await balances(w.stores, OLD), NONE, "OLD to the cent");
    assert.deepEqual((await ordersFor(w.stores, NEW)).map((o) => o.id),
      [ORDER], "the order at NEW");
  });

  await t.test("move-refused", async (s) => {
    quiet(s);

    const w = await world(s);

    await saveCustomer(w.stores, { email: OTHER, name: "Sam" });
    await asFarm(w, { stores: takenOverAt(w.stores, pathOf(), "record",
      async () => {
        await w.stores.customers.set(creditKey(OLD), {
          ...await getLedger(w.stores, OLD), movingTo: OTHER,
          movingSince: NOW.toISOString(),
        });
      }) });
    heldTo25(w, "job.rename.move-refused", [OLD, NEW]);
  });

  await t.test("stale-mark", async (s) => {
    quiet(s);

    const w = await world(s);

    await markedBefore(w, "gone");
    await accountAt(w, OLD, "Alex Newcomer");
    await jobsAt(w, later(20 * MINUTE));
    heldTo25(w, "job.rename.stale-mark", [OLD, NEW]);
  });
});

// POST /api/gift-cards/redeem with `code`, from `session`'s browser.
// -> { status, body }
const redeemAt = async (w, session, code, when) => {
  w.time(when);

  const res = await giftCards(new Request(
    "https://x/api/gift-cards/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json", "sec-fetch-site": "same-origin",
        cookie: `nff_session=${session.id}`,
      },
      body: JSON.stringify({ code }),
    }), {
    stores: w.stores, env: ENV, now: when, ip: "10.0.0.7", mail: w.box.mail,
  });

  return { status: res.status, body: await res.json().catch(() => null) };
};

// A $50 card Sam gave Pat at OLD, not yet claimed: -> { card, code }
const cardForPat = async (w) => {
  fakeSquare.forgetFake();
  await setCount(w.stores, SKU, STOCK);

  return issueCard(w.stores, {
    amount: CARD_CENTS, buyer: { name: "Sam Other", email: OTHER },
    recipient: { name: "Pat Example", email: OLD }, message: "",
    deliverOn: null, origin: "farm", now: NOW,
  });
};

// What the ledger at `email` holds, mid-move or not, where a page
// shows what a spend can use (criterion 30). -> { credit, giftCard }
const heldAt = async (w, email) => ({
  credit: await heldBalance(w.stores, email, CREDIT),
  giftCard: await heldBalance(w.stores, email, GIFT_CARD),
});

// What each band leaves once the jobs finish.
const FINAL = {
  before: HELD,
  moving: HELD,
  after: { credit: 0, giftCard: HELD.giftCard + CARD_CENTS },
};

test("30. From `freeze` starting until `drop-ledger` is done, a spend " +
  "or a claim at either address gets today's MOVING words and nothing " +
  "waits. Between `record` and `freeze` a spend uses only the new " +
  "address's own balance. After `drop-ledger`, every spend and claim " +
  "reads the new ledger whole. Each balance to the cent.", async (t) => {
  quiet(t);

  const bands = new Set();

  await inEachWindow(t, cardForPat, async (w, cut, _answer, { card, code }) => {
    const band = bandOf(w);
    const where = `${cut}, ${band}`;
    const when = later(MINUTE);
    const atNew = await createSession(w.stores, NEW, { now: when });
    const waits = [];
    const sleep = async (ms) => {
      waits.push(ms);
    };
    // The page at NEW shows the $10 of credit only once it is there.
    const spent = await orderAt(w, NEW, when, {
      session: atNew, use: { credit: true }, sleep,
      claimedTotal: band === "after" ? 2_000 : 3_000,
    });

    bands.add(band);
    if (band === "moving") {
      assert.deepEqual([spent.status, spent.data],
        [422, { errors: { payment: SPEND_MOVING } }], `${where}: a spend`);

      const added = await redeemAt(w, atNew, code, when);

      assert.deepEqual([added.status, added.body],
        [409, { errors: { code: CLAIM_MOVING } }], `${where}: a claim`);
      assert.equal((await claimCard(w.stores, card.number,
        { email: OLD, now: when })).status, "moving",
      `${where}: the farm's claim at OLD`);
      // What each ledger holds, not what a page shows ($0 in the band):
      // nothing spent, nothing lost.
      assert.deepEqual(await heldAt(w, OLD), HELD,
        `${where}: OLD to the cent`);
      const atNewNow = await heldAt(w, NEW);

      assert.ok([NONE, HELD].some((b) => isDeepStrictEqual(b, atNewNow)),
        `${where}: NEW none or all of it, to the cent`);
    } else if (band === "before") {
      assert.equal(spent.status, 200, `${where}: the spend placed`);
      assert.deepEqual(await heldAt(w, OLD), HELD,
        `${where}: OLD untouched, to the cent`);
      assert.deepEqual(await balances(w.stores, NEW), NONE,
        `${where}: NEW's own balance, none`);
    } else {
      assert.equal(spent.status, 200, `${where}: the spend placed`);
      assert.equal((await redeemAt(w, atNew, code, when)).body?.status,
        "added", `${where}: the claim added at NEW`);
      assert.deepEqual(await balances(w.stores, NEW), FINAL.after,
        `${where}: NEW whole, to the cent`);
      assert.deepEqual(await balances(w.stores, OLD), NONE,
        `${where}: OLD to the cent`);
    }
    assert.deepEqual(waits, [], `${where}: nothing waits`);

    await jobsAt(w, later(15 * MINUTE));
    await jobsAt(w, later(40 * MINUTE));
    assert.deepEqual(await balances(w.stores, NEW), FINAL[band],
      `${where}: NEW to the cent once done`);
    assert.deepEqual(await balances(w.stores, OLD), NONE,
      `${where}: OLD to the cent once done`);
  });
  assert.deepEqual([...bands].sort(), ["after", "before", "moving"],
    "a window in each band");
});

// PUT /api/account/cart from `session`'s browser. -> { status, body }
const saveCartAt = async (w, session, when) => {
  w.time(when);

  const res = await account(new Request("https://x/api/account/cart", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json", "sec-fetch-site": "same-origin",
      cookie: `nff_session=${session.id}`,
    },
    body: JSON.stringify({ payload: { second: true }, savedAt: 5 }),
  }), { stores: w.stores, env: ENV, now: when, mail: w.box.mail });

  return { status: res.status, body: await res.json().catch(() => null) };
};

const cardsOf = (w) => [...w.stores.orders.data]
  .filter(([key]) => /^giftcard\/\d{4}-\d{3}$/.test(key))
  .map(([, v]) => v);
const cardOf = (w, placed) => cardsOf(w).find((c) =>
  JSON.stringify(c.order ?? "").includes(placed.data.orderId));

test("31. Venmo, gift cards and the cart in the window: a Venmo payment " +
  "under way before it refuses the rename at `start`, one captured in " +
  "it is recorded at the new address, a card the customer or anyone else " +
  "buys in it goes to the new address, and a second device's cart is " +
  "answered signed out.", async (t) => {
  quiet(t);

  await t.test("a Venmo payment under way first: refused at `start`",
    async (s) => {
      const w = await world(s);

      await saveCheckout(w.stores, {
        key: "attempt-1", paypalOrderId: "PAYPAL_ORDER_1",
        order: { customer: { email: OLD } },
      });

      const { error } = await asFarm(w);

      assert.equal(error?.message, venmoWords(OLD), "today's words");
      assert.equal(await getCustomer(w.stores, NEW), null, "nothing moved");
    });

  await t.test("a Venmo payment captured in the window: at NEW",
    (s) => inEachWindow(s, async (w) => {
      const { square, paypal } = await checkoutWorld({ signedIn: false });

      await setCount(w.stores, SKU, STOCK);

      return { square, paypal };
    }, async (w, where, _answer, drivers) => {
      const key = "00000000-0000-4000-8000-000000000031";
      const made = await placeAt(w, order(key, {
        email: OLD, payment: VENMO,
      }), later(MINUTE), drivers);

      assert.equal(made.status, 200, `${where}: the Venmo order made`);

      const paid = await placeAt(w, order(key, {
        email: OLD, payment: captureOf(made.data.paypalOrderId),
      }), later(2 * MINUTE), drivers);

      assert.equal(paid.status, 200, `${where}: captured`);
      assert.equal((await getOrder(w.stores, made.data.orderId))?.customer
        .email, NEW, `${where}: recorded at NEW`);
      await jobsAt(w, later(15 * MINUTE));
      await jobsAt(w, later(40 * MINUTE));
      assert.equal((await getOrder(w.stores, made.data.orderId))?.customer
        .email, NEW, `${where}: at NEW once done`);
      assert.deepEqual(await ordersFor(w.stores, OLD), [],
        `${where}: none at OLD`);
    }));

  await t.test("cards bought in the window: at NEW",
    (s) => inEachWindow(s, async (w) => {
      fakeSquare.forgetFake();
      await setCount(w.stores, SKU, STOCK);
    }, async (w, where) => {
      // Pat, from the change's own session, the page still showing OLD.
      const own = await orderAt(w, OLD, later(MINUTE), {
        session: w.session, claimedTotal: 8_000,
        lines: [{ sku: SKU, qty: 1 }, emailed(50)],
      });
      // Sam, for Pat at OLD.
      const given = await orderAt(w, OTHER, later(2 * MINUTE), {
        claimedTotal: 8_000,
        lines: [{ sku: SKU, qty: 1 },
          emailed(50, { to: "Pat Example", email: OLD })],
      });

      assert.deepEqual([own.status, given.status], [200, 200],
        `${where}: both bought`);
      assert.equal(cardOf(w, own)?.buyer?.email, NEW,
        `${where}: Pat's card bought by NEW`);
      assert.equal(cardOf(w, given)?.recipient?.email, NEW,
        `${where}: Sam's card for NEW`);
      assert.equal(cardMails(w.box.sent).filter((m) => addressed(m, OLD))
        .length, 0, `${where}: no card emailed to OLD`);
      assert.ok(cardMails(w.box.sent).some((m) => addressed(m, NEW)),
        `${where}: Sam's card emailed to NEW`);
    }));

  await t.test("a second device's cart: signed out", (s) => inEachWindow(s,
    (w) => createSession(w.stores, OLD, { now: NOW }),
    async (w, where, _answer, second) => {
      const saved = await saveCartAt(w, second, later(MINUTE));

      assert.deepEqual([saved.status, saved.body],
        [401, { error: "Please sign in." }], `${where}: signed out`);
      await jobsAt(w, later(15 * MINUTE));
      await jobsAt(w, later(40 * MINUTE));

      const cart = await w.stores.customers.get(`cart/${addressHash(NEW)}`);

      assert.deepEqual([cart?.payload, cart?.savedAt], [null, 1],
        `${where}: the account's cart at NEW`);
      assert.equal(await w.stores.customers.get(`cart/${addressHash(OLD)}`),
        null, `${where}: none at OLD`);
    }));
});

// Writes in flight on the old record when the new one stood: an order's
// customer stamp, and an account action's `interaction`, each later
// than what the new record holds.
const STAMPED = later(2 * MINUTE).toISOString();
const IN_FLIGHT = {
  "an order's stamp": { phone: "401-555-0142", lastOrderAt: STAMPED },
  "an interaction": { interaction: { at: STAMPED, kind: "account" } },
};
const RERUNS = {
  "the farm's rerun": (w) => asFarm(w, { when: later(5 * MINUTE) }),
  "the jobs": (w) => jobsAt(w, later(15 * MINUTE)),
};

// Pat's rename cut once the new record stands, unmarked done.
const cutAtRecord = async (w) => {
  await asFarm(w, { stores: cutAt(w.stores, pathOf(), "record", "throw") });
  assert.equal((await getCustomer(w.stores, NEW))?.renamedBy,
    recordOf(w.stores)?.createdAt, "tagged with its job");
};

// The record at `email` changed by `fields`, straight in the store.
const landOn = async (w, email, fields) => {
  const key = customerKey(email);

  await w.stores.customers.set(key,
    { ...await w.stores.customers.get(key), ...fields });
};

// The rename ended `done` as an uncut one, Pat's account whole at NEW.
// -> the record at NEW
const finishedAtNew = async (w) => {
  assert.equal(recordOf(w.stores)?.end?.status, "done", "finished");
  assert.equal(await getCustomer(w.stores, OLD), null, "none at OLD");

  const record = await getCustomer(w.stores, NEW);

  assert.equal(record?.avatar, "chick", "Pat's account at NEW");
  assert.equal(record.renamedBy, undefined, "the tag cleared");
  assert.deepEqual(await balances(w.stores, NEW), HELD, "NEW to the cent");
  assert.deepEqual(await balances(w.stores, OLD), NONE, "OLD to the cent");
  assert.deepEqual((await ordersFor(w.stores, NEW)).map((o) => o.id),
    [ORDER], "the order once at NEW");

  return record;
};

const noAlert = (w) => assert.deepEqual(w.box.sent.filter((m) =>
  addressed(m, ENV.DEV_NOTIFICATIONS_EMAIL)), [], "no alert");

test("32. `record` tags the new record with its job (`renamedBy`, the job " +
  "record's `createdAt`), and a new record carrying this job's tag is its " +
  "own on every rerun, whatever the old record holds now. Only an untagged " +
  "record, or one tagged by another job, refuses `taken`. `drop-record` " +
  "clears the tag, and carries over a later `lastOrderAt` and " +
  "`interaction` from the old record, and `phone` with that later order.",
async (t) => {
  for (const [write, fields] of Object.entries(IN_FLIGHT)) {
    for (const [by, rerun] of Object.entries(RERUNS)) {
      await t.test(`${write}, then ${by}`, async (s) => {
        quiet(s);

        const w = await world(s);

        await cutAtRecord(w);
        await landOn(w, OLD, fields);

        const result = await rerun(w);

        assert.equal(result?.error, undefined, "no refusal");

        const record = await finishedAtNew(w);

        for (const [field, value] of Object.entries(fields)) {
          assert.deepEqual(record[field], value, `${field} carried over`);
        }
        noAlert(w);
      });
    }
  }

  await t.test("an older value at the old record never overwrites a " +
    "newer one at the new", async (s) => {
    quiet(s);

    const w = await world(s);
    const newer = later(10 * MINUTE).toISOString();
    const theirs = {
      phone: "401-555-0177", lastOrderAt: newer,
      interaction: { at: newer, kind: "account" },
    };

    await cutAtRecord(w);
    await landOn(w, NEW, theirs);
    await landOn(w, OLD, {
      ...IN_FLIGHT["an order's stamp"], ...IN_FLIGHT["an interaction"],
    });
    await jobsAt(w, later(15 * MINUTE));

    const record = await finishedAtNew(w);

    for (const [field, value] of Object.entries(theirs)) {
      assert.deepEqual(record[field], value, `NEW's own ${field} kept`);
    }
  });

  await t.test("a stranger's record at the old address after a cut delete " +
    "is never read for it", async (s) => {
    quiet(s);

    const w = await world(s);
    const customers = faultyStore(w.stores.customers, (method, key) =>
      (method === "delete" && key === customerKey(OLD) ? "lose" : null));

    await asFarm(w, { stores: { ...w.stores, customers } });
    assert.equal(await getCustomer(w.stores, OLD), null, "the delete landed");

    const was = await getCustomer(w.stores, NEW);
    const stranger = later(20 * MINUTE).toISOString();

    await accountAt(w, OLD, "Alex Newcomer");
    await landOn(w, OLD, {
      phone: "401-555-0188", lastOrderAt: stranger,
      interaction: { at: stranger, kind: "account" },
    });
    await jobsAt(w, later(30 * MINUTE));
    await asFarm(w, { when: later(31 * MINUTE), resume: true });
    await jobsAt(w, later(2 * HOUR));

    const record = await getCustomer(w.stores, NEW);

    for (const field of ["phone", "lastOrderAt", "interaction"]) {
      assert.deepEqual(record?.[field], was?.[field],
        `none of the stranger's ${field}`);
    }
    assert.equal((await getCustomer(w.stores, OLD))?.phone, "401-555-0188",
      "the stranger's record theirs");
  });

  await t.test("a record tagged by another job: refused `taken`",
    async (s) => {
      quiet(s);

      const w = await world(s);
      const theirs = {
        ...await getCustomer(w.stores, OLD), email: NEW,
        renamedBy: "2026-01-01T00:00:00.000Z",
      };

      await saveCustomer(w.stores, theirs);

      const { error } = await asFarm(w);

      assert.equal(error?.message, takenWords(NEW), "today's words");
      assert.equal((await getCustomer(w.stores, OLD))?.avatar, "chick",
        "Pat whole at OLD");
      assert.deepEqual(await balances(w.stores, OLD), HELD,
        "OLD to the cent");
      assert.equal((await getCustomer(w.stores, NEW))?.renamedBy,
        theirs.renamedBy, "theirs as it was");
    });
});

// A $50 card Sam bought for Pat at OLD, sent on `on`. -> the order
const scheduledFor = async (w, when, on) => {
  const placed = await orderAt(w, OTHER, when, {
    claimedTotal: 8_000,
    lines: [{ sku: SKU, qty: 1 },
      emailed(50, { to: "Pat Example", email: OLD, on })],
  });

  assert.equal(placed.status, 200, `the card for ${on} bought`);

  return placed;
};

const TOMORROW = "2026-10-07";
const SEND_TIME = at(TOMORROW, 8);

// The card `placed` bought, held to criterion 33: sent once, to NEW,
// none to OLD, and Sam's order still showing the address Sam typed.
const sentOnceToNew = async (w, placed, where) => {
  const number = cardOf(w, placed)?.number;
  const carrying = (email) => numbersIn(cardMails(w.box.sent)
    .filter((m) => addressed(m, email))).filter((n) => n === number);

  assert.ok(number, `${where}: the card`);
  assert.equal(carrying(NEW).length, 1, `${where}: sent once, to NEW`);
  assert.equal(carrying(OLD).length, 0, `${where}: none to OLD`);
  assert.equal((await getOrder(w.stores, placed.data.orderId)).lines
    .find((l) => l.giftCard)?.giftCard?.email, OLD,
  `${where}: Sam's order shows what Sam typed`);
};

test("33. A gift card whose send day is set, naming the closed address as " +
  "recipient, goes to the current address whenever it is sent: one " +
  "scheduled before the window, re-addressed by `orders`, and one " +
  "scheduled in it, each sent once to the new address on a day inside " +
  "the window or after the job ends. The buyer's order keeps the address " +
  "the buyer typed.", async (t) => {
  quiet(t);

  await t.test("scheduled before, sent inside the window", async (s) => {
    const w = await world(s);

    fakeSquare.forgetFake();
    await setCount(w.stores, SKU, STOCK);

    const placed = await scheduledFor(w, NOW, TOMORROW);

    // Held closed past the send day: parked `move-refused`.
    await saveCustomer(w.stores, { email: THIRD, name: "Lee" });
    await asFarm(w, { when: later(MINUTE), stores: takenOverAt(w.stores,
      pathOf(), "record", async () => {
        await w.stores.customers.set(creditKey(OLD), {
          ...await getLedger(w.stores, OLD), movingTo: THIRD,
          movingSince: NOW.toISOString(),
        });
      }) });
    assert.equal(recordOf(w.stores)?.parked?.reason, "move-refused");
    await jobsAt(w, SEND_TIME);
    await jobsAt(w, later(2 * HOUR, SEND_TIME));
    assert.equal(await closedNow(w), true, "still closed when it was sent");
    await sentOnceToNew(w, placed, "parked");
  });

  await t.test("scheduled before or inside, sent after the job ends",
    (s) => inEachWindow(s, async (w) => {
      fakeSquare.forgetFake();
      await setCount(w.stores, SKU, STOCK);

      return scheduledFor(w, NOW, TOMORROW);
    }, async (w, where, _answer, before) => {
      const inside = await scheduledFor(w, later(MINUTE), TOMORROW);

      await jobsAt(w, later(15 * MINUTE));
      await jobsAt(w, later(40 * MINUTE));
      assert.ok(recordOf(w.stores)?.end, `${where}: the job ended`);
      assert.equal(cardOf(w, before)?.recipient?.email, NEW,
        `${where}: the earlier card re-addressed`);
      assert.equal(cardOf(w, inside)?.recipient?.email, NEW,
        `${where}: the card bought inside recorded for NEW`);
      await jobsAt(w, SEND_TIME);
      await jobsAt(w, later(2 * HOUR, SEND_TIME));
      await sentOnceToNew(w, before, `${where}, before`);
      await sentOnceToNew(w, inside, `${where}, inside`);
    }));
});

test("11, guard R8. An empty ledger's `credit-moved/` mark is written " +
  "once: a rerun after a cut in `freeze` writes no second one.",
async (t) => {
  quiet(t);

  const w = await world(t, { empty: true });
  const mark = `credit-moved/${addressHash(OLD)}`;
  let writes = 0;
  const watched = (stores) => ({
    ...stores,
    customers: faultyStore(stores.customers, (method, key) => {
      if (key === mark) writes += 1;

      return null;
    }),
  });

  await asFarm(w, {
    stores: cutAt(watched(w.stores), pathOf(), "freeze", "throw"),
  });
  assert.equal(writes, 1, "the mark written");
  assert.equal((await asFarm(w, {
    stores: watched(w.stores), when: later(MINUTE),
  })).error, undefined, "the rerun finishes");
  assert.equal(writes, 1, "no second write");
  assert.equal((await w.stores.customers.get(mark))?.at, NOW.toISOString(),
    "the first run's mark");
});

test("10 and 16, guard R11. A rerun of `freeze` leaves the freeze as it " +
  "stood, its time the first run's, so a frozen ledger ages from when it " +
  "froze, and the rerun copies and deletes it.", async (t) => {
  quiet(t);

  const w = await world(t);
  const frozen = () => w.stores.customers.data.get(creditKey(OLD));

  await asFarm(w, { stores: cutAt(w.stores, pathOf(), "freeze", "throw") });
  assert.equal(frozen()?.movingSince, NOW.toISOString(), "frozen at NOW");
  await asFarm(w, {
    stores: cutAt(w.stores, pathOf(), "copy", "throw"), when: later(HOUR),
  });
  assert.deepEqual([frozen()?.movingTo, frozen()?.movingSince],
    [NEW, NOW.toISOString()], "still frozen, from NOW");
  assert.equal((await asFarm(w, { when: later(2 * HOUR) })).error,
    undefined, "the rerun finishes");
  assert.equal(frozen(), undefined, "copied and deleted");
  assert.deepEqual(await balances(w.stores, NEW), HELD, "NEW to the cent");
});
