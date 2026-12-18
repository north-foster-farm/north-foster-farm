// Criteria tests for the merge on the job base (docs/resumable-jobs.md,
// "Merge", phase 4), for QA's first look at pull request #1081:
// criterion 24's readers of a balance, the `hosts` step (step 5) with a
// host the farm changed in the window, criterion 3's one log record at
// every cut with step 14's fields, a parked merge's words, criterion
// 28's second merge from a finished source, and the outcomes of
// criteria 3, 5, 19 and 25 held at every cut where a mutant survived
// the earlier files. Criteria 1 to 27 are test/job-merge.test.mjs to
// -4, whose headers name the seams.
//
// Written from the document by an agent that does not build it. What
// each test expects is the contract. The seams, beyond the document's
// words and those files':
// - Criterion 24 sends readers that are not pages to the rename's
//   criterion 30, the source for the old address and the target for
//   the new. Its readers are those of test/job-rename-9.test.mjs: GET
//   /api/me, POST /api/group, POST /api/gift-cards/redeem, the
//   card-added email, bin/credit-grant.mjs `grantCommand`,
//   lib/membership.mjs `voidMemberCredit` (`groups credit --void`) and
//   the read `groups credit`, run by test/groups-credit-run.mjs.
// - The band is read from the stores: the source's ledger marked
//   `movingTo` or the target's `movingFrom` is the band, from `freeze`
//   until `drop-ledger` is done; neither, after it. A merge's window
//   opens at `freeze`, so no window comes before the band.
// - A session's balance at the source is Pat's own cookie from before
//   the merge.
// - The farm's `groups set vff host=<email>` is its two writes, as
//   bin/nff makes them: `setGroupHost` and one `host.set` audit line.
// - A log line is the JSON the console is given.
// - Step 14's record is read from the orders store's `merge-log/`
//   keys. Today's fields are test/job-merge-today.json's applied
//   report, captured before phase 4, with `orders` counted as today's
//   line counted them, on that capture's world (two orders).
// - What the command prints for a parked merge is `mergeCustomer`'s
//   thrown message, as bin/nff prints it.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { dollars } from "../assets/scripts/order/lib/totals.mjs";
import { grantCommand } from "../bin/credit-grant.mjs";
import { handle as auth } from "../netlify/functions/auth.mjs";
import { handle as giftCards } from "../netlify/functions/gift-cards.mjs";
import { handle as groupApi } from "../netlify/functions/group.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { closedBy } from "../netlify/functions/lib/closed-address.mjs";
import {
  creditKey, grantCredit, worth,
} from "../netlify/functions/lib/credit.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import {
  audit, auditLog, refOf,
} from "../netlify/functions/lib/group-log.mjs";
import {
  getGroupRecord, setGroupHost,
} from "../netlify/functions/lib/groups.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { voidMemberCredit } from "../netlify/functions/lib/membership.mjs";
import {
  cartKey, customerKey, getCustomer, ordersFor, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { groupsCredit } from "./groups-credit-run.mjs";
import { faultyStore, interleaved, snapshot } from "./job-kit.mjs";
import { TODAY } from "./job-merge-cases.mjs";
import {
  BALANCE, BY, CREDIT, DEAD, ENV, FROM, GIFT_CARD, GROUP, HOUR, INTO,
  LATER, NOW, PATH, SKU, SOON, STEPS, WINDOWS, cutShort, endedAt, finish,
  jobOf, lapse, listen, live, lostAt, merge, parsed, place, world,
} from "./job-merge-kit.mjs";
import { cutAt } from "./job-steps.mjs";

const SLOW = { timeout: 600_000 };
const OTHER = "sam.other@example.com";
const CARD = 5_000;
const CODE = "GYM-2026";
const GIFT_ENV = { ...ENV, GIFT_CARD_CODE_SECRET: "test-only-secret" };
const DAY = 24 * HOUR;
const at = (date) => date.toISOString();

const jobsRun = (w, now = LATER) => runJobs(w.stores, {
  now, realNow: now, env: ENV, mail: w.box.mail,
});

// The band of criterion 24.
const bandOf = (w) => {
  const from = w.stores.customers.data.get(creditKey(FROM));
  const into = w.stores.customers.data.get(creditKey(INTO));

  return from?.movingTo || into?.movingFrom ? "moving" : "after";
};

// Each window: a fresh world, `setup(w)`, the merge cut short there.
// -> `run(w, where, extra)` for each
const eachWindow = async (setup, run, windows = WINDOWS) => {
  for (const win of windows) {
    const w = await world();
    const extra = await setup(w);

    await cutShort(w, win);
    assert.ok(live(await jobOf(w)), `set up: ${win.name} is a window`);
    await run(w, win.name, extra);
  }
};

const cookieAt = async (w, email, when = SOON) =>
  `nff_session=${(await createSession(w.stores, email, { now: when })).id}`;

const posted = (path, body, cookie) => new Request(`https://x${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json",
    "sec-fetch-site": "same-origin", cookie },
  body: JSON.stringify(body),
});

// --- Criterion 24's readers -------------------------------------------

// GET /api/me: every balance the account page and checkout show.
const meShows = async (w, cookie) => {
  const res = await auth(new Request("https://x/api/me", {
    headers: { cookie },
  }), { stores: w.stores, env: ENV, now: SOON, mail: w.box.mail });
  const body = await res.json();

  return {
    credit: body.member?.credit ?? body.credit ?? 0,
    giftCard: body.member?.giftCard ?? body.giftCard ?? 0,
    total: body.creditTotal ?? 0,
  };
};

// POST /api/group with the group's code: the credit the order page is
// told it can take off.
const groupShows = async (w, cookie) => {
  const res = await groupApi(posted("/api/group", { code: CODE }, cookie),
    { stores: w.stores, now: SOON, ip: "", env: ENV });
  const body = await res.json().catch(() => null);

  return { status: res.status, credit: body?.credit };
};

// A $50 card given to Pat at the source, not yet claimed.
const cardFor = (w) => issueCard(w.stores, {
  amount: CARD, buyer: { name: "Sam Other", email: OTHER },
  recipient: { name: "Pat Example", email: FROM }, message: "",
  deliverOn: null, origin: "farm", now: NOW,
});

// POST /api/gift-cards/redeem. -> { status, body }
const redeem = async (w, cookie, { code }) => {
  const res = await giftCards(posted("/api/gift-cards/redeem", { code },
    cookie), { stores: w.stores, env: GIFT_ENV, now: SOON, ip: "10.0.0.9",
    mail: w.box.mail });

  return { status: res.status, body: await res.json().catch(() => null) };
};

const redeemShows = async (w, cookie, extra) =>
  (await redeem(w, cookie, extra)).body?.giftCard ?? 0;

// In each window: what `read` shows at the target, and while the
// ledger moves from Pat's own cookie at the source too, then at the
// target once the job ends.
const eachBand = async ({ setup = () => null, read, shows, done }) => {
  const seen = new Set();

  await eachWindow(setup, async (w, where, extra) => {
    const band = bandOf(w);

    seen.add(band);
    assert.deepEqual(await read(w, await cookieAt(w, INTO), extra),
      shows[band], `${where}, ${band}: at the target`);
    if (band === "moving") {
      assert.deepEqual(await read(w, w.cookie, extra), shows.moving,
        `${where}, ${band}: at the source, from Pat's own cookie`);
    }
    await finish(w);
    assert.deepEqual(await read(w, await cookieAt(w, INTO), extra), done,
      `${where}: at the target once the job ends`);
  });
  assert.ok(seen.has("moving") && seen.has("after"),
    `a window in the band and after it (${[...seen].join(", ")})`);
};

// `stores` with `act()` awaited once, just after the first write to the
// customer store's `key` lands.
const afterWrite = (stores, key, act) => {
  const { customers } = stores;
  let done = false;
  const wrap = (method) => async (k, ...rest) => {
    const result = await customers[method](k, ...rest);

    if (!done && k === key && (method === "set" || result)) {
      done = true;
      await act();
    }

    return result;
  };

  return { ...stores, customers: { ...customers, set: wrap("set"),
    swap: wrap("swap"), create: wrap("create") } };
};

// What each card-added email for `card` says the account holds, in
// cents.
const addedSays = (w, card) => w.box.sent.filter((m) => m.idempotencyKey
  === `giftcard-${card.number}-added`)
  .map((m) => String(m.text).match(/Your credit is now \$([\d,.]+)/))
  .map((found) => Math.round(Number(found?.[1].replace(/,/g, "")) * 100));

// A claim at `email` landed before `freeze`, its email going once the
// merge is in the band: it states what the claim left at `email`.
const cardAddedInBand = (email, says) => async () => {
  const w = await world();
  const extra = await cardFor(w);
  const cookie = await cookieAt(w, email, NOW);
  const held = afterWrite(w.stores, creditKey(email),
    () => cutShort(w, { step: "copy", mode: "throw" }));
  const claimed = await redeem({ ...w, stores: held }, cookie, extra);

  assert.equal(claimed.body?.status, "added", "the claim landed");
  assert.equal(bandOf(w), "moving", "its email went in the band");
  assert.deepEqual(addedSays(w, extra.card), [says],
    "the email states the balance its claim left");
};

const GRANT = 500;
const farmGrant = (w, email) => grantCommand([email], {
  stores: w.stores, out: () => {},
  flags: { amount: String(GRANT / 100), "reason-text": "A thank you" },
}).then(() => null, (error) => error);
const farmVoid = (w, email, now = SOON) => voidMemberCredit(w.stores, email,
  { by: { role: "farm" }, now }).then(() => null, (error) => error);

const voidLines = async (w) => (await auditLog(w.stores, GROUP))
  .filter((line) => line.action === "credit.void");
const ledgersOf = (w) => JSON.stringify([FROM, INTO]
  .map((email) => w.stores.customers.data.get(creditKey(email)) ?? null));

const refusedMoving = (error, what) => {
  assert.match(String(error?.message), /^The credit of \S+ is moving\b/,
    `${what}: refused with LedgerMoving's words`);
  assert.match(String(error?.message), /Nothing changed\./,
    `${what}: nothing changed`);
};

// `bin/nff groups credit <email>` prints `ledger`'s true totals and
// `note`.
const printsTrue = async (w, { email, ledger, note }, where) => {
  const lines = await groupsCredit(w.stores, email, SOON);
  const what = `${where}: groups credit ${email}`;

  assert.ok(String(lines[0]).includes(`credit ${dollars(worth(ledger.entries,
    CREDIT))}`), `${what}: the credit's true total (${lines[0]})`);
  assert.ok(String(lines[0]).includes(`gift card ${dollars(worth(
    ledger.entries, GIFT_CARD))}`),
  `${what}: the gift card money's true total (${lines[0]})`);
  assert.ok(lines.some((line) => line.trim() === note),
    `${what}: "${note}" (${lines.join(" | ")})`);
};

const ZERO = { credit: 0, giftCard: 0, total: 0 };
const WHOLE = { credit: BALANCE, giftCard: BALANCE, total: 2 * BALANCE };

describe("the merge on the job base, QA's first look at #1081", () => {
  it("24. Every reader that states a balance shows what a spend can use:"
    + " $0 at both addresses from `freeze` until `drop-ledger` is done and"
    + " the target's ledger whole after; readers that are not pages follow"
    + " the rename's criterion 30", SLOW, async (t) => {
    listen(t);

    await t.test("GET /api/me (auth.mjs): the account page and checkout",
      () => eachBand({ read: meShows,
        shows: { moving: ZERO, after: WHOLE }, done: WHOLE }));

    await t.test("POST /api/group (group.mjs, creditBalance): the credit"
      + " the order page takes off", () => {
      const none = { status: 200, credit: 0 };
      const whole = { status: 200, credit: BALANCE };

      return eachBand({ read: groupShows,
        shows: { moving: none, after: whole }, done: whole });
    });

    await t.test("POST /api/gift-cards/redeem (gift-cards.mjs,"
      + " creditBalance): the gift card money a claim's answer states",
    () => eachBand({ setup: cardFor, read: redeemShows,
      shows: { moving: 0, after: BALANCE + CARD }, done: BALANCE + CARD }));

    await t.test("the card-added email, a claim at the target before"
      + " `freeze`, its email in the band: the balance that claim left",
    cardAddedInBand(INTO, CARD));

    await t.test("the card-added email, a claim at the source before"
      + " `freeze`, its email in the band: the balance that claim left",
    cardAddedInBand(FROM, 2 * BALANCE + CARD));

    await t.test("bin/nff credit grant and groups credit --void, at either"
      + " address in the band: refused with LedgerMoving's words, nothing"
      + " written, no log or audit line", async () => {
      const lines = listen(t);
      let ran = 0;

      await eachWindow(() => null, async (w, where) => {
        if (bandOf(w) !== "moving") return;
        ran += 1;

        const was = ledgersOf(w);
        const from = lines.length;

        for (const email of [FROM, INTO]) {
          refusedMoving(await farmGrant(w, email),
            `${where}: a grant to ${email}`);
          refusedMoving(await farmVoid(w, email),
            `${where}: a void at ${email}`);
        }
        assert.equal(ledgersOf(w), was, `${where}: neither ledger written`);
        assert.deepEqual(lines.slice(from)
          .filter((line) => /credit\.(grant|void)/.test(line)), [],
        `${where}: no log line`);
        assert.deepEqual(await voidLines(w), [], `${where}: no audit line`);
      });
      assert.ok(ran > 0, "some window in the band");
    });

    await t.test("bin/nff groups credit <email>, in the band: runs and"
      + " prints each ledger's true totals with its moving note",
    async () => {
      const seen = { from: 0, into: 0 };

      await eachWindow(() => null, async (w, where) => {
        const from = w.stores.customers.data.get(creditKey(FROM));
        const into = w.stores.customers.data.get(creditKey(INTO));

        if (from?.movingTo) {
          seen.from += 1;
          await printsTrue(w, { email: FROM, ledger: from,
            note: `moving to ${INTO}` }, where);
        }
        if (into?.movingFrom) {
          seen.into += 1;
          await printsTrue(w, { email: INTO, ledger: into,
            note: "moving here from another address" }, where);
        }
      });
      assert.ok(seen.from > 0 && seen.into > 0,
        `windows with each ledger marked (${seen.from}, ${seen.into})`);
    });

    await t.test("the void's audit line and the grant's log line record"
      + " true amounts", async () => {
      const lines = listen(t);
      const w = await world();

      await merge(w);
      assert.equal(await farmVoid(w, INTO, new Date(LATER.getTime() + HOUR)),
        null, "voided");
      assert.deepEqual((await voidLines(w)).map((line) => [line.before,
        line.after]), [[{ balance: BALANCE },
        { balance: 0, voided: BALANCE }]], "the void's line");
      assert.equal(await farmGrant(w, INTO), null, "granted");
      assert.deepEqual(parsed(lines)
        .filter((line) => line.event === "credit.grant")
        .map((line) => [line.before, line.after]),
      [[{ balance: 0 }, { balance: GRANT }]], "the grant's line");
    });
  });

  it("Step 5 and criterion 26. A host the farm hands to another person in"
    + " the window stands, and the job writes no `host.set` line for that"
    + " group", SLOW, async (t) => {
    listen(t);

    const before = WINDOWS.filter((win) => STEPS.indexOf(win.step)
      < STEPS.indexOf("hosts"));

    for (const win of before) {
      await t.test(win.name, async () => {
        const w = await world();

        await cutShort(w, win);
        assert.ok(live(await jobOf(w)), "set up: a window");

        // `bin/nff groups set vff host=<OTHER>`, as the command writes it.
        const stored = await getGroupRecord(w.stores, GROUP);
        const record = await setGroupHost(w.stores, GROUP, OTHER,
          { now: SOON });

        await audit(w.stores, { group: GROUP, by: { role: "farm" },
          action: "host.set", target: record.host,
          before: { host: stored.host }, after: { host: record.host },
          now: SOON });
        await finish(w);
        assert.equal((await jobOf(w))?.end?.status, "done", "the job ended");
        assert.equal((await getGroupRecord(w.stores, GROUP))?.host, OTHER,
          "the farm's host stands");

        const hostLines = (await auditLog(w.stores, GROUP))
          .filter((line) => line.action === "host.set");

        assert.deepEqual(hostLines.map((line) => [line.at,
          line.refs?.["before.host"], line.refs?.["after.host"]]),
        [[at(SOON), refOf(FROM), refOf(OTHER)]],
        "one `host.set` line, the farm's, true: the job wrote none");
      });
    }
  });

  it("3 and step 14. One masked `merge-log/<key>/<createdAt>` record per"
    + " merge once it has ended, at every cut, throw and lost answer, the"
    + " record's own create included, carrying today's fields; its"
    + " shipped copy at most once", SLOW, async (t) => {
    const lines = listen(t);
    // `perks` counts the perks the run that made the record moved, a
    // rerun's fewer (criterion 1: test/merge-perk-rerun.test.mjs, test
    // 2, unchanged). A cut from `log` on leaves the cut run's record;
    // a cut before it leaves the record to the rerun, which moves the
    // perks only when the cut came before `perks`.
    const ranPerks = (step) => STEPS.indexOf(step) >= STEPS.indexOf("log")
      || STEPS.indexOf(step) < STEPS.indexOf("perks");
    const ENDS = [
      ...STEPS.flatMap((step) => ["throw", "lose"].map((mode) => ({
        name: `cut at \`${step}\` (${mode})`,
        stores: (w) => (mode === "throw" ? cutAt(w.stores, PATH, step, mode)
          : lostAt(w.stores, (_m, key, value) => key === PATH
            && Boolean(value?.steps?.[step]?.doneAt))),
        perks: ranPerks(step) ? TODAYS_LINE.perks : 0,
      }))),
      { name: "cut at the record's create (throw)",
        stores: (w) => ({ ...w.stores, orders: faultyStore(w.stores.orders,
          (_m, key) => (logKey(key) ? "throw" : null)) }), perks: 0 },
      { name: "cut at the record's create (lose)",
        stores: (w) => lostAt(w.stores, (_m, key) => logKey(key)),
        perks: TODAYS_LINE.perks },
      { name: "uncut", stores: (w) => w.stores, perks: TODAYS_LINE.perks },
    ];

    for (const end of ENDS) {
      await t.test(end.name, async () => {
        lines.splice(0);

        const w = await todaysWorld();

        await merge(w, { stores: end.stores(w) }).catch(() => null);
        await finish(w);

        // The ended record, read before the sweep clears its end mark.
        const job = await jobOf(w);

        assert.equal(job?.end?.status, "done", "the merge ended");
        await lapse(w, DEAD);
        await jobsRun(w, new Date(LATER.getTime() + HOUR));
        await merge(w, { now: new Date(LATER.getTime() + 2 * HOUR) })
          .catch(() => null);
        loggedOnce(w, job, lines, { want: { ...TODAYS_LINE,
          perks: end.perks } });
      });
    }
  });

  it("Busy words. A rerun that meets a parked merge prints no time, and"
    + " names the park and the key", SLOW, async (t) => {
    listen(t);

    const PARKS = {
      "move-refused": async (w) => {
        const customers = interleaved(w.stores.customers,
          (_m, key) => key === creditKey(FROM), () => w.stores.customers
            .set(creditKey(FROM), { ...w.stores.customers.data
              .get(creditKey(FROM)), movingTo: OTHER,
            movingSince: LATER.toISOString() }));

        await merge(w, { stores: { ...w.stores, customers } })
          .catch(() => null);
      },
      tries: async (w) => {
        for (let i = 0; i < 8 && !(await jobOf(w))?.parked; i++) {
          await lapse(w, DEAD);
          await merge(w, { stores: cutAt(w.stores, PATH, "copy", "throw") })
            .catch(() => null);
        }
      },
    };

    for (const [reason, park] of Object.entries(PARKS)) {
      await t.test(reason, async () => {
        const w = await world();

        await park(w);
        assert.equal((await jobOf(w))?.parked?.reason, reason,
          "set up: parked");
        await lapse(w, DEAD);

        const said = await merge(w).then((report) => (report?.status
          === "busy" ? `Running elsewhere until ${report.until}.` : null),
        (error) => error.message);

        assert.equal(said, `This merge is parked (${reason}). Nothing`
          + " changed. Run bin/nff jobs stuck, then bin/nff jobs resume"
          + ` merge ${addressHash(FROM)}.`);
        assert.doesNotMatch(String(said), /\d{4}-\d\d-\d\dT/, "no time");
      });
    }
  });

  it("28. A merge asked again after one from the same source finished"
    + " answers `already` only with nothing at the source; with a record"
    + " there it is a new merge under a new `createdAt`; with a ledger or"
    + " an order and no record, today's words for no source record",
  SLOW, async (t) => {
    const lines = listen(t);
    const AGAIN = new Date(LATER.getTime() + DAY);
    const ORDER = "NFF-2610-AGAIN1";
    const GRANTED = 700;
    const ASKED = {
      record: (w) => saveCustomer(w.stores, { email: FROM,
        name: "Pat Again" }),
      ledger: (w) => grantCredit(w.stores, FROM, { amount: GRANTED,
        from: { group: GROUP, round: "2026-10-11", kind: "host" },
        now: AGAIN }),
      order: (w) => saveOrder(w.stores, { id: ORDER, status: "paid",
        submittedAt: AGAIN.toISOString(),
        customer: { email: FROM, name: "Pat Again" },
        lines: [{ sku: SKU, label: "Whole", qty: 1, unitPrice: 30,
          lineTotal: 30 }],
        totals: { total: 3_000 } }, AGAIN),
    };
    const ended = async () => {
      const w = await world();

      await merge(w);

      const first = await jobOf(w);

      assert.equal(first?.end?.status, "done", "set up: the first ended");

      return { w, first };
    };
    const again = (w) => merge(w, { now: AGAIN }).then((report) => report,
      (error) => ({ refused: error.message }));

    await t.test("nothing at the source: `already`, nothing changed",
      async () => {
        const { w } = await ended();
        const before = snapshot(w.stores);
        const report = await again(w);

        assert.equal(report?.already, true, JSON.stringify(report));
        assert.equal(snapshot(w.stores), before, "nothing changed");
      });

    const CASES = [["record"], ["record", "ledger", "order"]];

    for (const made of CASES) {
      await t.test(`${made.join(", ")} at the source: a new merge`,
        async () => {
          const { w, first } = await ended();

          for (const what of made) await ASKED[what](w);
          lines.splice(0);

          const report = await again(w);
          const job = await jobOf(w);

          assert.notEqual(report?.already, true, JSON.stringify(report));
          assert.equal(report?.refused, undefined, report?.refused);
          assert.equal(job?.end?.status, "done", "the new merge ended");
          assert.notEqual(job?.createdAt, first.createdAt,
            "its record replaces the ended one, a new `createdAt`");
          assert.equal(await getCustomer(w.stores, FROM), null,
            "the source's new record deleted");
          assert.ok(await getCustomer(w.stores, INTO), "the target stands");
          assert.deepEqual(logsOf(w).map(([key]) => key).sort(),
            [logPath(first), logPath(job)].sort(),
            "one log record for each merge, each under its own key");
          loggedOnce(w, job, lines, { fields: false });
          if (made.includes("ledger")) {
            const into = w.stores.customers.data.get(creditKey(INTO));

            assert.equal(worth(into?.entries ?? [], CREDIT),
              BALANCE + GRANTED, "the new grant moved to the target");
          }
          if (made.includes("order")) {
            assert.deepEqual((await ordersFor(w.stores, INTO))
              .filter((o) => o.id === ORDER).map((o) => o.customer.email),
            [INTO], "the new order moved to the target");
            assert.deepEqual(await ordersFor(w.stores, FROM), [],
              "none left at the source");
          }
        });
    }

    for (const what of ["ledger", "order"]) {
      await t.test(`a ${what} and no record at the source: today's words`
        + " for no source record, nothing changed", async () => {
        const { w } = await ended();

        await ASKED[what](w);

        const before = snapshot(w.stores);
        const report = await again(w);

        assert.deepEqual(report, { refused: TODAY["refused: no source"
          + " record"].refused });
        assert.equal(snapshot(w.stores), before, "nothing changed");
      });
    }
  });
});

// --- Step 14's record ---------------------------------------------------

const logKey = (key) => key.startsWith("merge-log/");
const logPath = (job) => `merge-log/${addressHash(FROM)}/${job?.createdAt}`;
const logsOf = (w) => [...w.stores.orders.data.entries()]
  .filter(([key]) => key.startsWith(`merge-log/${addressHash(FROM)}/`));

// The world of today's recorded applied merge (test/job-merge-cases.mjs):
// two orders, one paid with both balances.
const todaysWorld = async () => {
  const w = await world();

  await place(w, { credit: true, gift: true,
    key: "00000000-0000-4000-9600-000000000001" });
  await place(w, { key: "00000000-0000-4000-9600-000000000002" });

  return w;
};

// Today's `customer.merged` line, from the recorded applied merge's
// report: step 14's fields, `orders` counted.
const TODAYS_LINE = (() => {
  const r = TODAY.applied.report;

  return {
    event: "customer.merged", by: BY, record: maskEmail(FROM),
    target: maskEmail(INTO), orders: r.orders.length, perks: r.perks,
    credit: r.credit, supportMessages: r.supportMessages,
    sessionsEnded: r.sessionsEnded, signInLinksVoided: r.signInLinksVoided,
    linksRepointed: r.linksRepointed, group: r.group,
    groupDropped: r.groupDropped, hostOf: r.hostOf, cart: r.cart,
    resend: r.resend, square: r.square,
  };
})();
const fieldsOf = (line) => Object.fromEntries(Object.keys(TODAYS_LINE)
  .map((name) => [name, line?.[name]]));

// One record for `job`'s merge, masked, with the fields `want` holds
// (unless `fields` is false), and its shipped copy at most once.
const loggedOnce = (w, job, lines, {
  fields = true, want = TODAYS_LINE,
} = {}) => {
  const mine = logsOf(w).filter(([key]) => key === logPath(job));
  const text = JSON.stringify(mine);

  assert.equal(mine.length, 1, `one record at ${logPath(job)}`);
  for (const email of [FROM, INTO]) {
    assert.ok(!text.includes(email), `no full address (${text})`);
  }

  const [, record] = mine[0];

  assert.ok(String(record.id).includes(addressHash(FROM))
    && String(record.id).includes(job.createdAt),
  `its id, the job's key with its createdAt (${record.id})`);
  if (fields) assert.deepEqual(fieldsOf(record), want);

  const copies = parsed(lines).filter((line) => line.event
    === "customer.merged");

  assert.ok(copies.length <= 1, `the copy at most once (${copies.length})`);
  if (fields && copies.length) assert.deepEqual(fieldsOf(copies[0]),
    want, "the copy as the record");
};

// --- Outcomes held at every cut ----------------------------------------

// Every window and the uncut merge: `setup(w)`, then the merge cut
// there and finished. -> `check(w, where)` for each
const everyEnd = async (setup, check) => {
  for (const win of [{ step: null, name: "uncut" }, ...WINDOWS]) {
    const w = await world();

    await setup(w);
    if (win.step) {
      await cutShort(w, win);
      await finish(w);
    } else {
      await merge(w);
    }
    assert.equal((await jobOf(w))?.end?.status, "done",
      `${win.name}: the job ended`);
    await check(w, win.name);
  }
};

const fromLines = async (w, action, email) =>
  (await auditLog(w.stores, GROUP)).filter((line) => line.action === action
    && line.refs?.target === refOf(email) && line.at >= at(LATER));

describe("outcomes at every cut (QA's surviving mutants)", () => {
  it("5 (M9, the group's `since`). With an earlier membership of the"
    + " target in the log, the merge writes its own `member.remove` and"
    + " `member.add` once each", SLOW, async (t) => {
    listen(t);
    await everyEnd(async (w) => {
      const line = (action, group, days) => audit(w.stores, { group: GROUP,
        by: { role: "farm" }, action, target: INTO,
        before: { group: group ? null : GROUP },
        after: { group }, now: new Date(NOW.getTime() - days * DAY) });

      await line("member.add", GROUP, 30);
      await line("member.remove", null, 20);
    }, async (w, where) => {
      assert.equal((await fromLines(w, "member.remove", FROM)).length, 1,
        `${where}: the source's \`member.remove\` once`);
      assert.equal((await fromLines(w, "member.add", INTO)).length, 1,
        `${where}: the target's \`member.add\` once`);
    });
  });

  it("3 (M16, perks). The target ends holding the source's perk, open and"
    + " marked from the source, once", SLOW, async (t) => {
    listen(t);
    await everyEnd(() => null, async (w, where) => {
      const perks = (await getCustomer(w.stores, INTO))?.perks ?? [];

      assert.deepEqual(perks.map((p) => [p.type, p.mergedFrom,
        p.removedAt ?? null]), [["free-delivery", refOf(FROM), null]],
      `${where}: the perk moved, open`);
    });
  });

  it("3 (M18, the cart). The target ends with the source's cart, and none"
    + " is left at the source", SLOW, async (t) => {
    listen(t);

    const cart = { payload: { lines: [{ sku: SKU, qty: 2 }] }, savedAt: 7 };

    await everyEnd((w) => w.stores.customers.set(cartKey(FROM), cart),
      async (w, where) => {
        assert.deepEqual((await w.stores.customers.get(cartKey(INTO)))
          ?.payload, cart.payload, `${where}: the source's cart at the target`);
        assert.ok(endedAt(w, cartKey(FROM)),
          `${where}: none at the source, its tombstone standing`);
      });
  });

  it("25 (M20). A subscription that lands on the source record in the"
    + " window is never carried to the target", SLOW, async (t) => {
    listen(t);

    let landed = 0;

    await eachWindow(() => null, async (w, where) => {
      const source = await w.stores.customers.get(customerKey(FROM));

      if (!source) return;
      landed += 1;
      // A write in flight, past any check: the source opts in.
      await w.stores.customers.set(customerKey(FROM), {
        ...source, marketing: true, marketingAt: at(SOON),
        marketingSource: "signup",
        consent: [...source.consent || [], { action: "in", type: "signup",
          detail: "a write in flight", at: at(SOON), recordedAt: at(SOON),
          capturedBy: null, evidence: null }],
      });
      await finish(w);
      assert.equal((await jobOf(w))?.end?.status, "done",
        `${where}: the job ended`);
      assert.notEqual((await getCustomer(w.stores, INTO))?.marketing, true,
        `${where}: the target not subscribed`);
    });
    assert.ok(landed > 0, "some window with the source record standing");
  });

  it("19 (M25, M26, recall). A cut at `log` leaves both records and the"
    + " source closed, and the next jobs run writes the line and deletes"
    + " the source; a cut once `drop-record` started with the source"
    + " standing is finished, not ended `finished`", SLOW, async (t) => {
    const lines = listen(t);

    for (const mode of ["throw", "lose"]) {
      await t.test(`cut at \`log\` (${mode})`, async () => {
        lines.splice(0);

        const w = await world();

        await cutShort(w, { step: "log", mode });
        assert.ok(live(await jobOf(w)), "a window");
        assert.ok(await getCustomer(w.stores, FROM), "the source stands");
        assert.ok(await getCustomer(w.stores, INTO), "the target stands");
        assert.equal(Boolean(await closedBy(w.stores, FROM)), true,
          "the source closed");
        await lapse(w, DEAD);
        await jobsRun(w);
        const job = await jobOf(w);

        assert.equal(job?.end?.status, "done", "ended done");
        assert.equal(await getCustomer(w.stores, FROM), null,
          "the source deleted");
        loggedOnce(w, job, lines, { fields: false });
      });
    }

    await t.test("cut once `drop-record` started, the source standing",
      async () => {
        const w = await world();
        const started = (_m, key, value) => key === PATH
          && Boolean(value?.steps?.["drop-record"]?.startedAt);

        await merge(w, { stores: lostAt(w.stores, started) })
          .catch(() => null);
        assert.ok(await getCustomer(w.stores, FROM),
          "set up: the source stands");
        await lapse(w, DEAD);
        await jobsRun(w);
        assert.equal((await jobOf(w))?.end?.status, "done", "ended done");
        assert.equal(await getCustomer(w.stores, FROM), null,
          "the source deleted");
      });
  });
});

