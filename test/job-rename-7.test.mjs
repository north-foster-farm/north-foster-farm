// Criteria tests for phase 3 of #1044, round 4: consent and every
// writer of a customer record at the closed address
// (docs/resumable-jobs.md, "Email change and the farm's rename",
// criteria 32 and 34 to 36 as of 2026-12-16), and criterion 25's whole
// alert. Criteria 2 to 33 are test/job-rename.test.mjs and -2 to -6,
// whose headers name the seams. Beyond those:
// - A withdrawal by the list email's link is the /news/ page's POST
//   /api/news/unsubscribe { token }, and by the one-click header the
//   mail app's POST /api/news/unsubscribe?token= (RFC 8058). The token
//   is lib/news.mjs `unsubscribeLinks`'s, made before the window. By
//   the account page it is PATCH /api/account/profile { marketing:
//   false } from the session that followed the change's link, the one
//   criterion 24 keeps signed in through the window.
// - Resend's webhook path, and the farm's command, are `todo`: no
//   delivery of Resend's `contact.updated` or `contact.deleted` is
//   recorded under test/fixtures/resend/ (only its contacts API), and
//   no command in bin/nff withdraws consent (`audience remove` takes
//   out an import, which is not a decline).
// - "The audience sync as the fake answers it" is lib/news.mjs
//   `syncAudience` on test/resend-fixture.mjs, the recorded contacts
//   API, holding a subscribed contact at the new address.
// - A write in flight landing on the old record is one whose read came
//   before the window and whose write is held until the change has run
//   to its cut. A change made to the old record by a path the table
//   misses is a raw write of the record, as such a path would make it.
// - The balance shown is GET /api/me's `credit` and `giftCard`, which
//   the account page and checkout read, from a session at each
//   address made just before.
// - A reward is lib/rounds.mjs `settleReward` of a round closed before
//   the window, kept by the host; the roster is lib/group-log.mjs
//   `groupMembers`, and the host the group's record.
//
// Written from the document, before the change was built, by an agent
// that does not build it. What each test expects is the contract.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { handle as accountApi } from "../netlify/functions/account.mjs";
import { handle as authApi } from "../netlify/functions/auth.mjs";
import { handle as inviteApi } from "../netlify/functions/invite.mjs";
import { handle as joinApi } from "../netlify/functions/join.mjs";
import { handle as newsApi } from "../netlify/functions/news.mjs";
import { handle as stagingApi } from "../netlify/functions/staging.mjs";
import {
  RENAME_BUSY, applyAudience, decideAddress, forgetCustomer, mergeCustomer,
  removeCustomer, setCustomer, setNames,
} from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { grantCommand } from "../bin/credit-grant.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { creditKey } from "../netlify/functions/lib/credit.mjs";
import { createFarmOrder } from "../netlify/functions/lib/farm-orders.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import {
  auditLog, joinLog, groupMembers,
} from "../netlify/functions/lib/group-log.mjs";
import {
  getGroupRecord, groupOf, joinGroup, joinTokenOf, setGroupCode, setGroupHost,
} from "../netlify/functions/lib/groups.mjs";
import { addInvite } from "../netlify/functions/lib/invites.mjs";
import {
  runJobs, sweepMadeCustomers,
} from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  drainSquareQueue, ensureMemberId, queueSquareReference, syncMembers,
} from "../netlify/functions/lib/member-id.mjs";
import { removeMember } from "../netlify/functions/lib/membership.mjs";
import {
  importSubscribers, optIn, removeImported, requestSubscribe,
  sendOwedWelcomes, syncAudience, unsubscribe, unsubscribeLinks,
} from "../netlify/functions/lib/news.mjs";
import { addPerk, removePerk } from "../netlify/functions/lib/perks.mjs";
import {
  customerKey, getCustomer, getOrder, listMadeCustomers, noteMadeCustomer,
  saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { quietAccounts } from "../netlify/functions/lib/retention.mjs";
import {
  closeRound, settleReward,
} from "../netlify/functions/lib/rounds.mjs";
import { setCount } from "../netlify/functions/lib/stock.mjs";
import terms from "../netlify/functions/lib/terms.mjs";
import { logsOf, quiet } from "./giftcard-sales.mjs";
import {
  CARD, ENV as SHOP, SKU, STOCK, order,
} from "./job-checkout-kit.mjs";
import { faultyStore, snapshot } from "./job-kit.mjs";
import {
  ENV, HELD, HOUR, MINUTE, NEW, NOW, OLD, OTHER, SAM_HELD, accountAt,
  alertsOf, asFarm, askLink, balances, bandOf, closedNow, cutChange, cuts,
  holdsNone, inEachWindow, jobsAt, later, mailTo, markedBefore, pathOf,
  placeAt, recordOf, wholeAlert, world,
} from "./job-rename-kit.mjs";
import { body as recorded } from "./recorded.mjs";
import { resendFake } from "./resend-fixture.mjs";
import { cutAt, takenOverAt } from "./job-steps.mjs";
import { followedTo } from "./job-deletion-moves.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";

const DAY = 24 * HOUR;
const movingWords = (email) => `The credit of ${email} is moving to ` +
  "another address. Finish that move first. Nothing changed.";
// The audience, configured as production's is, on the recorded fake.
const AUDIENCE = {
  SITE_URL: "https://northfosterfarm.com",
  RESEND_AUDIENCE_ID: "aud", RESEND_API_KEY: "k",
};
const SIGNED_OUT = [401, { error: "Please sign in." }];

// The customers, links and orders as they stand.
const stored = (w) => {
  const { customers, auth, orders } = w.stores;

  return snapshot({ customers, auth, orders });
};
const rawOld = (w) => JSON.stringify(w.stores.customers.data
  .get(customerKey(OLD)) ?? null);

// The jobs run until the rename is through, as they would over an hour.
const finish = async (w) => {
  for (const minutes of [15, 40, 90]) {
    if (recordOf(w.stores)?.end) break;
    await jobsAt(w, later(minutes * MINUTE));
  }
  const { status, reason } = recordOf(w.stores)?.end ?? {};

  // Done, or ended `finished` when a lost delete's answer left nothing
  // to do (criterion 28).
  assert.ok(status === "done" || reason === "finished",
    `the rename through: ${status} ${reason}`);
};

// A request from the browser, `session` its cookie when given.
const from = (handle, method, path, body, w, when, {
  session = null, type = "application/json", env = ENV,
} = {}) => {
  w.time(when);

  return handle(new Request(`https://x${path}`, {
    method,
    headers: {
      "Content-Type": type, "sec-fetch-site": "same-origin",
      ...(session ? { cookie: `nff_session=${session.id}` } : {}),
    },
    ...(body === null ? {} : {
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  }), { stores: w.stores, env, now: when, mail: w.box.mail,
    ip: "10.0.0.8" })
    .then(async (res) => ({
      status: res.status, headers: res.headers,
      body: await res.json().catch(() => null),
    }));
};

// Today's answer to a farm command, thrown or returned, as text.
const said = (promise) => promise.then((value) => JSON.stringify(value),
  (error) => String(error?.message));

// Pat on Farm News at OLD before the window, and the list email's
// unsubscribe token. -> the token
const onTheList = async (w) => {
  await optIn(w.stores, OLD, { source: "signup" }, later(-DAY));

  const { page } = await unsubscribeLinks(w.stores, OLD,
    { env: ENV, now: later(-DAY) });

  return new URL(page).searchParams.get("unsubscribe");
};

// Criterion 34's end, once the jobs finish: the new record opted out,
// the old gone, and a rerun, a jobs run and the audience sync turning
// nothing back on.
const heldOut = async (w, where) => {
  await finish(w);
  assert.equal(await getCustomer(w.stores, OLD), null, `${where}: OLD gone`);
  assert.equal((await getCustomer(w.stores, NEW))?.marketing, false,
    `${where}: opted out at NEW`);
  assert.equal((await asFarm(w, { when: later(2 * HOUR) })).error,
    undefined, `${where}: the rerun answers`);
  await jobsAt(w, later(3 * HOUR));

  const resend = resendFake([{ email: NEW, unsubscribed: false }]);

  await syncAudience(w.stores, {
    env: AUDIENCE, fetchImpl: resend.fetchImpl, now: later(4 * HOUR),
    pace: 0,
  });
  assert.equal((await getCustomer(w.stores, NEW))?.marketing, false,
    `${where}: still opted out after the rerun, the jobs and the sync`);
};

// The paths of criterion 34 that can be run, each as the customer
// takes it in the window.
const WITHDRAWALS = {
  "the unsubscribe link": (w, token, when) => from(newsApi, "POST",
    "/api/news/unsubscribe", { token }, w, when),
  "the one-click header": (w, token, when) => from(newsApi, "POST",
    `/api/news/unsubscribe?token=${token}`, "List-Unsubscribe=One-Click",
    w, when, { type: "application/x-www-form-urlencoded" }),
  "the account page": (w, _token, when) => from(accountApi, "PATCH",
    "/api/account/profile", { marketing: false }, w, when,
    { session: w.session }),
};

// The write of `key` held until `release()`: -> { stores, arrived,
// release }
const heldAt = (w, key) => {
  let reached;
  let release;
  let held = false;
  const arrived = new Promise((resolve) => {
    reached = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { customers } = w.stores;
  const hold = (write) => async (k, ...rest) => {
    if (!held && k === key) {
      held = true;
      reached();
      await gate;
    }

    return write(k, ...rest);
  };

  return {
    stores: {
      ...w.stores,
      customers: {
        ...customers, set: hold(customers.set),
        swap: hold(customers.swap), create: hold(customers.create),
      },
    },
    arrived,
    release: () => release(),
  };
};

// Farm News mail to OLD or NEW: a confirmation (keyed `news-`) or a
// welcome (keyed `welcome-`, with its List-Unsubscribe header). A
// receipt is not one: it goes to the address typed (criterion 33).
const newsTo = (w) => [...mailTo(w, OLD), ...mailTo(w, NEW)]
  .filter((m) => /^(news|welcome)-/.test(String(m.idempotencyKey))
    || Boolean(m.headers?.["List-Unsubscribe"]));

const consentOf = (record) => JSON.stringify({
  marketing: record?.marketing ?? null,
  marketingAt: record?.marketingAt ?? null,
  marketingSource: record?.marketingSource ?? null,
  consent: record?.consent ?? null,
});

test("34. A withdrawal of consent made in the window, by any path, holds " +
  "at the new address when the job ends, and a subscription never comes " +
  "back because of the move. Opted out wins at the carry-over, and a " +
  "subscription made for the closed address in the window is applied " +
  "nowhere.", async (t) => {
  for (const [path, withdraw] of Object.entries(WITHDRAWALS)) {
    await t.test(`by ${path}, at every cut from \`record\` on`, (s) =>
      inEachWindow(s, onTheList, async (w, where, _answer, token) => {
        quiet(s);

        const answer = await withdraw(w, token, later(MINUTE));

        assert.equal(answer.status, 200, `${where}: ${path} answers 200`);
        await heldOut(w, where);
      }));
  }

  await t.test("by Resend's webhook", {
    todo: "no recorded delivery of Resend's contact.updated (unsubscribed) " +
      "or contact.deleted: record both with bin/fixtures/record",
  }, () => {
    assert.fail("needs the recorded deliveries");
  });

  await t.test("by the farm's command", {
    todo: "no bin/nff command withdraws consent: `customers set` takes " +
      "no marketing, `audience remove` is not a decline",
  }, () => {
    assert.fail("needs the command");
  });

  await t.test("opted out at the old record, subscribed at the new at the " +
    "carry-over: opted out wins", async (s) => {
    quiet(s);

    let carried = 0;

    for (const cut of await cuts()) {
      const w = await world(s);
      const token = await onTheList(w);
      const held = heldAt(w, customerKey(OLD));
      // The link followed before the window, its write landing after.
      const pending = unsubscribe(held.stores, token, { now: later(MINUTE) });

      await Promise.race([held.arrived, pending]);
      await cutChange(w, cut);

      const closed = await closedNow(w);

      held.release();
      await pending;
      if (closed && await getCustomer(w.stores, OLD)) {
        const where = `cut at write ${cut.at} (${cut.mode})`;

        carried += 1;
        await heldOut(w, where);
        assert.equal((await getCustomer(w.stores, NEW)).consent.at(-1)
          ?.action, "out", `${where}: carried with its consent event`);
      }
    }
    assert.ok(carried > 0, "some cut lands the withdrawal on the old record");
  });

  await t.test("a subscription naming the closed address: the form, an " +
    "earlier confirm link and an order's box change neither record",
  (s) => inEachWindow(s, async (w) => {
    fakeSquare.forgetFake();
    await setCount(w.stores, SKU, STOCK);

    const { url } = await requestSubscribe(w.stores, { email: OLD },
      { now: later(-HOUR), env: ENV, send: false });

    return new URL(url).searchParams.get("token");
  }, async (w, where, _answer, token) => {
    quiet(s);

    const was = [consentOf(await getCustomer(w.stores, OLD)),
      consentOf(await getCustomer(w.stores, NEW))];
    const sent = newsTo(w).length;
    const form = await from(newsApi, "POST", "/api/news/subscribe",
      { email: OLD, firstName: "Pat" }, w, later(MINUTE));
    const confirm = await from(newsApi, "GET",
      `/api/news/confirm?token=${token}`, null, w, later(2 * MINUTE));
    const payload = order(randomUUID(), { email: OLD, payment: CARD });

    payload.customer.marketing = true;

    const placed = await placeAt(w, payload, later(3 * MINUTE));

    assert.deepEqual([form.status, form.body], [200, { ok: true }],
      `${where}: the form's answer`);
    assert.equal(confirm.status, 303, `${where}: the confirm link redirects`);
    assert.match(confirm.headers.get("location") || "",
      /\/news\/\?news=expired$/, `${where}: to ?news=expired`);
    assert.equal(placed.status, 200, `${where}: the order placed`);
    assert.deepEqual([consentOf(await getCustomer(w.stores, OLD)),
      consentOf(await getCustomer(w.stores, NEW))], was,
    `${where}: neither record's consent changed`);
    assert.equal(newsTo(w).length, sent,
      `${where}: no Farm News mail to either address`);
    await finish(w);
    assert.notEqual((await getCustomer(w.stores, NEW))?.marketing, true,
      `${where}: no one subscribed`);
    assert.equal(newsTo(w).length, sent, `${where}: nor once done`);
  }));
});

// The fields the old record can hold, each with a value no world holds,
// and another for the new record. `lastOrderAt`, `interaction` and
// `phone` keep their own rule (a later order's), so a value is later.
const FIELDS = {
  name: ["Pat Later", "Pat Newest"],
  firstName: ["Patricia", "Patty"],
  lastName: ["Exampler", "Examplest"],
  avatar: ["hen", "duck"],
  address: [{ address1: "1 Example Road", city: "Testville", zip: "00001" },
    { address1: "2 Example Road", city: "Testville", zip: "00002" }],
  discountGroup: ["friends", "family"],
  language: ["fr", "de"],
  memberGroup: [{ id: "vff", joinedAt: NOW.toISOString(), via: "farm" },
    { id: "vff", joinedAt: later(HOUR).toISOString(), via: "code" }],
  reminders: [{ pickup: false }, { pickup: true }],
  autoplay: [false, true],
  quietNoticeAt: [later(MINUTE).toISOString(), later(HOUR).toISOString()],
};
const LATER_ORDER = {
  lastOrderAt: later(30 * DAY).toISOString(),
  phone: "401-555-0142",
  interaction: { kind: "order", at: later(30 * DAY).toISOString() },
};

test("32. `drop-record` carries over every field only the old record " +
  "changed since `record`, the new record's standing where both changed, " +
  "never a subscription, nothing of a stranger's record, and it clears " +
  "the job's tag.", async (t) => {
  const values = Object.fromEntries(Object.entries(FIELDS)
    .map(([field, [value]]) => [field, value]));
  // Only the old record changed, and a subscription made there.
  const write = {
    ...values, ...LATER_ORDER, marketing: true,
    marketingAt: later(MINUTE).toISOString(), marketingSource: "signup",
  };
  const fields = [...Object.keys(FIELDS), ...Object.keys(LATER_ORDER)];

  await t.test("only the old record changed: each field carried, its " +
    "subscription never, and the tag cleared", async (s) => {
    quiet(s);

    let changed = 0;

    await inEachWindow(s, () => null, async (w, where) => {
      const old = await getCustomer(w.stores, OLD);

      if (!old) return;
      changed += 1;
      await w.stores.customers.set(customerKey(OLD), { ...old, ...write });
      await finish(w);

      const after = await getCustomer(w.stores, NEW);

      assert.equal(after.renamedBy, undefined, `${where}: the tag cleared`);
      assert.notEqual(after.marketing, true, `${where}: no subscription`);
      for (const field of fields) {
        assert.deepEqual(after[field], write[field],
          `${where}: ${field} carried`);
      }
    });
    assert.ok(changed > 0, "windows with the old record standing");
  });

  await t.test("a stranger's record at the old address after a cut " +
    "delete: nothing of it, and the tag cleared", async (s) => {
    quiet(s);

    let gone = 0;

    await inEachWindow(s, () => null, async (w, where) => {
      if (await getCustomer(w.stores, OLD)) return;
      gone += 1;

      const before = await getCustomer(w.stores, NEW);

      await w.stores.customers.set(customerKey(OLD), {
        email: OLD, ...write, createdAt: later(MINUTE).toISOString(),
      });
      await finish(w);

      const after = await getCustomer(w.stores, NEW);

      assert.equal(after.renamedBy, undefined, `${where}: the tag cleared`);
      for (const field of [...fields, "marketing"]) {
        assert.deepEqual(after[field] ?? null, before[field] ?? null,
          `${where}: ${field} never the stranger's`);
      }
    });
    assert.ok(gone > 0, "windows with the old record deleted");
  });

  await t.test("both changed: the new record's stands", async (s) => {
    quiet(s);

    const w = await world(s);

    await asFarm(w, { stores: cutAt(w.stores, pathOf(), "cart", "throw") });

    const old = await getCustomer(w.stores, OLD);
    const fresh = await getCustomer(w.stores, NEW);
    const theirs = Object.fromEntries(Object.entries(FIELDS)
      .map(([field, [, value]]) => [field, value]));

    await w.stores.customers.set(customerKey(OLD), { ...old, ...values });
    await w.stores.customers.set(customerKey(NEW), { ...fresh, ...theirs });
    await finish(w);

    const after = await getCustomer(w.stores, NEW);

    assert.equal(after.renamedBy, undefined, "the tag cleared");
    for (const [field, value] of Object.entries(theirs)) {
      assert.deepEqual(after[field], value, `${field}: the new record's`);
    }
  });
});

// Two windows, one cut before `auth` and one after: the farm's rename
// cut at `orders` and at `cart`. `run(w, where, extra)`.
const twoWindows = async (t, setup, run) => {
  for (const step of ["orders", "cart"]) {
    const w = await world(t);
    const extra = await setup(w);

    await asFarm(w, { stores: cutAt(w.stores, pathOf(), step, "throw") });
    assert.ok(await closedNow(w), `cut at ${step}: OLD closed`);
    await run(w, `cut at ${step}`, extra);
  }
};

// The row's answers.
const resolved = async (w, where, act, check) => {
  const old = rawOld(w);

  await act();
  assert.equal(rawOld(w), old, `${where}: the old record untouched`);
  await check(await getCustomer(w.stores, NEW));
};
const skipped = async (w, where, act) => {
  const old = rawOld(w);
  const sent = mailTo(w, OLD).length;

  await act();
  assert.equal(rawOld(w), old, `${where}: the old record left alone`);
  assert.equal(mailTo(w, OLD).length, sent, `${where}: nothing sent to OLD`);
};
const busy = async (w, where, runs) => {
  const before = stored(w);

  for (const [name, run] of Object.entries(runs)) {
    assert.ok((await said(run())).includes(RENAME_BUSY),
      `${where}: ${name} answers "${RENAME_BUSY}"`);
  }
  assert.equal(stored(w), before, `${where}: nothing changed`);
};
const nothingSent = async (w, where, runs) => {
  for (const [name, run] of Object.entries(runs)) {
    const sent = mailTo(w, OLD).length;
    const answer = await run();

    assert.deepEqual([answer.status, answer.body], [200, { ok: true }],
      `${where}: ${name}, today's answer`);
    assert.equal(mailTo(w, OLD).length, sent, `${where}: ${name}, no link`);
  }
};

const when = () => later(MINUTE);

// Square as lib/square.mjs meets it, for the rows that reach it: the
// recorded customer answers (test/fixtures/square/), every request
// kept, as test/member-id.test.mjs has them.
const SQUARE_ENV = { ...ENV, SQUARE_ENV: "sandbox",
  SQUARE_ACCESS_TOKEN: "t", SQUARE_LOCATION_ID: "L" };
const MADE = "SQUARE_CUSTOMER_MADE_1";
// Square's own field name, the one this code sets.
const REFERENCE = "reference_id";
const squareAnswers = () => {
  const sent = [];
  const impl = async (url, init) => {
    const path = new URL(url).pathname;

    sent.push({ method: init.method, path,
      body: init.body ? JSON.parse(init.body) : null });

    let answer;

    if (path === "/v2/customers/search") {
      answer = recorded("square", "customers-search-found");
    } else if (init.method === "POST") {
      answer = recorded("square", "customer-create");
    } else {
      answer = recorded("square", "customer-update");
      answer.customer[REFERENCE] = JSON.parse(init.body)[REFERENCE];
    }

    return new Response(JSON.stringify(answer), { status: 200 });
  };

  return { sent, impl };
};

// One subtest per row of criterion 35's table, named by its writers.
const ROWS = {
  "`unsubscribe` (news)": (t) => twoWindows(t, onTheList,
    (w, where, token) => resolved(w, where, async () => {
      for (const withdraw of [WITHDRAWALS["the unsubscribe link"],
        WITHDRAWALS["the one-click header"]]) {
        assert.equal((await withdraw(w, token, when())).status, 200);
      }
    }, (fresh) => assert.equal(fresh.marketing, false,
      `${where}: opted out at NEW at once`))),
  "`resendLeft` (news)": { todo: "no recorded delivery of Resend's " +
    "contact.updated or contact.deleted (test/fixtures/resend/)" },
  "`touchCustomer` (records)": (t) => twoWindows(t, async (w) => {
    fakeSquare.forgetFake();
    await setCount(w.stores, SKU, STOCK);
  }, async (w, where) => {
    const was = await getCustomer(w.stores, NEW);
    const typed = { firstName: "Robin", lastName: "Typed",
      phone: "401-555-0177" };
    let placed = null;

    await resolved(w, where, async () => {
      const payload = order(randomUUID(), { email: OLD, payment: CARD });

      Object.assign(payload.customer, typed, { marketing: true });
      placed = await placeAt(w, payload, when());
      assert.equal(placed.status, 200);
    }, async (fresh) => {
      const { lastOrderAt, ...rest } = fresh;
      const { lastOrderAt: before, ...kept } = was;

      assert.notEqual(lastOrderAt ?? null, before ?? null,
        `${where}: the order stamped on NEW`);
      assert.deepEqual(rest, kept, `${where}: only lastOrderAt stamped, no ` +
        "typed name or phone filled, no one subscribed (34)");

      const made = await getOrder(w.stores, placed.data.orderId);

      assert.deepEqual([made?.customer.firstName, made?.customer.lastName,
        made?.customer.phone], [typed.firstName, typed.lastName, typed.phone],
      `${where}: the order keeps what was typed`);
    });
  }),
  "`createFarmOrder`": (t) => twoWindows(t, async (w) => {
    fakeSquare.forgetFake();
    await setCount(w.stores, SKU, STOCK);
  }, async (w, where) => {
    let made = null;

    await resolved(w, where, async () => {
      const { customer, lines, fulfilment } = order(randomUUID(),
        { email: OLD });

      made = await createFarmOrder(w.stores, { customer, lines, fulfilment },
        { key: `farm-${randomUUID()}`, now: when(), env: SHOP,
          mail: w.box.mail, square: fakeSquare });
    }, async () => {
      assert.equal(made?.ok, true, `${where}: the order made`);
      assert.equal((await getOrder(w.stores, made.order.id))?.customer.email,
        NEW, `${where}: at NEW`);
    });
  }),
  "`syncAudience` (news)": (t) => twoWindows(t, () => null,
    (w, where) => skipped(w, where, () => syncAudience(w.stores, {
      env: AUDIENCE, pace: 0, now: when(),
      fetchImpl: resendFake([{ email: OLD, unsubscribed: false }]).fetchImpl,
    }))),
  "`quietAccounts`": (t) => twoWindows(t, async (w) => {
    const pat = await getCustomer(w.stores, OLD);

    await saveCustomer(w.stores, { ...pat, createdAt: "2024-01-02T00:00:00Z",
      lastOrderAt: null, interaction: { kind: "sign-in",
        at: "2024-01-02T00:00:00.000Z" } });
  }, (w, where) => skipped(w, where, () => quietAccounts(w.stores,
    { env: ENV, mail: w.box.mail, now: when() }))),
  "`sendOwedWelcomes` (news)": (t) => twoWindows(t, async (w) => {
    await onTheList(w);
    await saveCustomer(w.stores, { ...await getCustomer(w.stores, OLD),
      welcome: { state: "held" } });
  }, (w, where) => skipped(w, where, () => sendOwedWelcomes(w.stores,
    { email: OLD, env: ENV, mail: w.box.mail, now: when() })
    .catch(() => null))),
  "`syncMembers`": (t) => twoWindows(t, async (w) => {
    await saveCustomer(w.stores, { ...await getCustomer(w.stores, OLD),
      memberGroup: { id: "vff", joinedAt: NOW.toISOString(), via: "farm" } });
  }, (w, where) => skipped(w, where, () => syncMembers(w.stores, [OLD],
    { by: "farmhand", env: ENV, now: when() }).catch(() => null))),
  "`confirmSubscribe` (news)": (t) => twoWindows(t, async (w) => {
    const { url } = await requestSubscribe(w.stores, { email: OLD },
      { now: later(-HOUR), env: ENV, send: false });

    return new URL(url).searchParams.get("token");
  }, async (w, where, token) => {
    const before = stored(w);
    const answer = await from(newsApi, "GET",
      `/api/news/confirm?token=${token}`, null, w, when());

    assert.equal(answer.status, 303, `${where}: redirected`);
    assert.match(answer.headers.get("location") || "",
      /\/news\/\?news=expired$/, `${where}: to ?news=expired`);
    assert.equal(JSON.stringify(stored(w).customers),
      JSON.stringify(before.customers), `${where}: nothing written`);
  }),
  "`optIn` from the form": (t) => twoWindows(t, () => null,
    async (w, where) => {
      const before = stored(w);

      await nothingSent(w, where, {
        "the Farm News form": () => from(newsApi, "POST",
          "/api/news/subscribe", { email: OLD, firstName: "Pat" }, w, when()),
      });
      assert.equal(stored(w), before, `${where}: nothing written`);
    }),
  "`importSubscribers`, `removeImported`, `applyAudience`": (t) =>
    twoWindows(t, () => null, (w, where) => busy(w, where, {
      "audience import": () => importSubscribers(w.stores, [{
        email: OLD, firstName: "Pat", lastName: "Example",
      }], { date: "2026-09-01", market: "Foster", now: when(), env: ENV }),
      "audience remove": () => removeImported(w.stores, OLD,
        { by: "farmhand", now: when() }),
      "audience apply": () => applyAudience(w.stores,
        [{ email: OLD, action: "remove" }], { by: "farmhand", env: ENV,
          pace: 0, now: when() }),
    })),
  "`setCustomer`, `setNames`": (t) => twoWindows(t, () => null,
    (w, where) => busy(w, where, {
      "customers set": () => setCustomer(w.stores, OLD,
        { phone: "401-555-0199" }),
      "customers set first=": () => setNames(w.stores, OLD,
        { first: "Patricia" }, { by: "farmhand", env: ENV }),
    })),
  "`decideAddress`": (t) => twoWindows(t, () => null,
    (w, where) => busy(w, where, {
      "address approve": () => decideAddress(w.stores, OLD, "approved"),
      "address deny": () => decideAddress(w.stores, OLD, "denied"),
    })),
  // `customers delete` busy, and `customers forget` never refused: the
  // deletion's `land` finishes the rename first (its criterion 23).
  "`removeCustomer`, `forgetCustomer`": (t) => twoWindows(t, () => null,
    async (w, where) => {
      const deletion = `job/deletion/${addressHash(NEW)}`;

      await busy(w, where, {
        "customers delete": () => removeCustomer(w.stores, OLD,
          { by: "farmhand" }),
      });

      const forgot = await said(forgetCustomer(w.stores, OLD, {
        apply: true, by: "farmhand", env: ENV, now: when(),
        mail: w.box.mail, square: fakeSquare,
      }));

      assert.ok(!forgot.includes(RENAME_BUSY),
        `${where}: customers forget not refused`);
      for (const minutes of [15, 40, 90]) {
        if (w.stores.jobs.data.get(deletion)?.end) break;
        await jobsAt(w, later(minutes * MINUTE));
      }
      assert.ok(recordOf(w.stores)?.end, `${where}: the rename ended`);
      // The account taken away: the deletion followed it to NEW and deleted
      // it there (the deletion's criterion 29).
      await followedTo(w, where, { from: OLD, to: NEW, by: "farm",
        amount: HELD.giftCard });
      assert.equal(await getCustomer(w.stores, OLD), null,
        `${where}: none at OLD`);
    }),
  "`mergeCustomer`": (t) => twoWindows(t, (w) => accountAt(w, OTHER),
    async (w, where) => {
      const before = stored(w);

      assert.equal(await said(mergeCustomer(w.stores, OTHER, OLD, {
        apply: true, by: "farmhand", env: ENV, now: when(),
      })).then((text) => text.replace(/^"|"$/g, "")), movingWords(OLD),
      `${where}: today's words for a ledger mid-move (27)`);
      assert.equal(stored(w), before, `${where}: nothing changed`);
    }),
  "`addPerk`, `removePerk`": (t) => twoWindows(t, () => null,
    (w, where) => busy(w, where, {
      "perks add": () => addPerk(w.stores, OLD, "free-delivery",
        { by: "farmhand", now: when() }),
      "perks remove": () => removePerk(w.stores, OLD, "free-delivery",
        { by: "farmhand" }),
    })),
  "`addPerk`, `linkSquare`": (t) => twoWindows(t, async (w) => new URL(
    (await addInvite(w.stores, "free-delivery", { now: NOW, env: ENV })).url)
    .searchParams.get("t"),
  (w, where, token) => nothingSent(w, where, {
    "an invite's use": () => from(inviteApi, "POST", "/api/invite/request",
      { token, email: OLD }, w, when()),
  })),
  "`ensureCustomer`, `fillIn`": (t) => twoWindows(t, async (w) => {
    await setGroupCode(w.stores, "vff", { code: "GYM-2026", now: NOW });

    return joinTokenOf(w.stores, "vff", { now: NOW });
  }, (w, where, token) => nothingSent(w, where, {
    "a sign-in link": () => askLink(w, OLD, when()),
    "a join link": () => from(joinApi, "POST", "/api/join/request", {
      token, email: OLD, firstName: "Pat", lastName: "Example", news: false,
    }, w, when()),
  })),
  ["`updateProfile`, `saveAddress`, `leaving`, `noteInteraction`, " +
    "`memberCode`, `joinGroup`, `leaveGroup`, deletion"]: (t) => twoWindows(t,
    (w) => createSession(w.stores, OLD, { now: NOW }),
    async (w, where, session) => {
      const before = stored(w);
      const asks = {
        "the profile": ["PATCH", "/api/account/profile", { marketing: false }],
        "the address": ["PUT", "/api/account/address", { address1: "1 Lane" }],
        "a help message": ["POST", "/api/account/support",
          { subject: "Hi", message: "A question" }],
        "the deletion": ["POST", "/api/account/delete", { email: OLD }],
      };

      for (const [what, [method, path, body]] of Object.entries(asks)) {
        const answer = await from(accountApi, method, path, body, w, when(),
          { session });

        assert.deepEqual([answer.status, answer.body], SIGNED_OUT,
          `${where}: ${what}, signed out`);
      }
      assert.equal(stored(w), before, `${where}: nothing changed`);
    }),
  "`setGroupHost` (groups)": (t) => inEachWindow(t, () => null,
    async (w, where) => {
      const before = stored(w);
      const group = JSON.stringify(await getGroupRecord(w.stores, "vff"));

      // The command, `groups set vff host=<closed address>`, runs it.
      assert.ok((await said(setGroupHost(w.stores, "vff", OLD,
        { now: when() }))).includes(RENAME_BUSY),
      `${where}: answers "${RENAME_BUSY}"`);
      assert.equal(stored(w), before, `${where}: nothing changed`);
      assert.equal(JSON.stringify(await getGroupRecord(w.stores, "vff")),
        group, `${where}: the group as it was`);
      await finish(w);
      assert.notEqual((await getGroupRecord(w.stores, "vff"))?.host, OLD,
        `${where}: no host at OLD once done`);
    }),
  "`removeMember` (membership)": (t) => inEachWindow(t, (w) => joinGroup(
    w.stores, OLD, "vff", { now: later(-DAY), via: "code" }),
  async (w, where) => {
    const pats = async () => (await groupMembers(w.stores, "vff"))
      .map((m) => m.email).filter((e) => [OLD, NEW].includes(e));

    assert.deepEqual(await pats(), [NEW], `${where}: the roster, at NEW`);

    // The host's page and `groups remove` both run it.
    const removed = await removeMember(w.stores, "vff", OLD,
      { by: { role: "farm" }, now: when() });

    assert.deepEqual(removed, { ok: true }, `${where}: removed`);
    assert.equal((await getCustomer(w.stores, NEW))?.memberGroup ?? null,
      null, `${where}: from NEW`);
    await finish(w);
    assert.equal((await getCustomer(w.stores, NEW))?.memberGroup ?? null,
      null, `${where}: and still once done`);
    assert.deepEqual(await pats(), [], `${where}: off the roster`);

    const lines = (await auditLog(w.stores, "vff"))
      .filter((line) => line.action === "member.remove");

    assert.equal(lines.length, 1, `${where}: one member.remove line`);
    assert.ok(JSON.stringify(lines[0]).includes(maskEmail(NEW))
      && !JSON.stringify(lines[0]).includes(maskEmail(OLD)),
    `${where}: naming NEW`);
  }),
  "`joinGroup` (groups)": (t) => inEachWindow(t, async (w) => {
    fakeSquare.forgetFake();
    await setCount(w.stores, SKU, STOCK);
    await setGroupCode(w.stores, "vff", { code: "GYM-2026", now: NOW });
  }, async (w, where) => {
    const payload = order(randomUUID(), { email: OLD, payment: CARD });

    payload.groupCode = "GYM-2026";

    const placed = await placeAt(w, payload, when());

    assert.equal(placed.status, 200, `${where}: the order placed`);
    assert.equal((await getOrder(w.stores, placed.data.orderId))?.group
      ?.key, "vff", `${where}: the order keeps its group`);
    await finish(w);
    assert.equal((await getCustomer(w.stores, NEW))?.memberGroup ?? null,
      null, `${where}: no one joined`);
  }),
  "`sweepMadeCustomers`": (t) => inEachWindow(t, (w) => noteMadeCustomer(
    w.stores, { customerId: MADE, email: OLD, orderId: "NFF-2610-GONE" },
    later(-3 * DAY)),
  async (w, where) => {
    const swept = await sweepMadeCustomers(w.stores, {
      env: SQUARE_ENV, now: when(), square: fakeSquare, remove: true,
    });

    assert.ok(!(swept ?? []).some((item) => item.customerId === MADE),
      `${where}: nothing swept for it`);
    assert.ok((await listMadeCustomers(w.stores))
      .some((made) => made.customerId === MADE), `${where}: its note kept`);
  }),
  "`syncSquareReference` (member-id)": (t) => inEachWindow(t, async (w) => {
    await joinGroup(w.stores, OLD, "vff", { now: later(-DAY), via: "qr" });

    const { memberId } = await ensureMemberId(w.stores, OLD,
      { by: { role: "farm" }, now: later(-DAY) });

    await queueSquareReference(w.stores, { email: OLD, memberId },
      { by: { role: "farm" }, now: later(-DAY) });

    return memberId;
  }, async (w, where, _answer, memberId) => {
    const net = squareAnswers();
    const { done } = await drainSquareQueue(w.stores, {
      env: SQUARE_ENV, fetchImpl: net.impl, now: when(),
    });

    assert.deepEqual(done.map((d) => [d.id, d.outcome]),
      [[memberId, "updated"]], `${where}: set, found by its member id`);

    const asked = JSON.stringify(net.sent);

    assert.ok(asked.includes(NEW) && !asked.includes(OLD),
      `${where}: Square asked about NEW, never OLD`);
  }),
  "the rename's own steps": (t) => twoWindows(t, () => null,
    (w) => finish(w)),
  "e2e `OPS`": async (t) => {
    const w = await world(t);
    const answer = await from(stagingApi, "POST", "/api/staging/e2e",
      { op: "ordersList", email: OLD }, w, when(),
      { env: { SITE_CONTEXT: "production", E2E_STAGING_TOKEN: "t" } });

    assert.equal(answer.status, 404, "not on production");
  },
};

// Criterion 35's table, as the document has it: each row's writers.
const tableRows = () => {
  const doc = readFileSync(new URL("../docs/resumable-jobs.md",
    import.meta.url), "utf8");
  const from35 = doc.slice(doc.indexOf("35. Every function that writes"));
  const lines = from35.slice(0, from35.indexOf("\n36. ")).split("\n")
    .filter((line) => /^\s+\|/.test(line)).slice(2);
  const rows = [];

  for (const line of lines) {
    const writer = line.split("|")[1].trim();
    const last = rows.at(-1);

    // A row runs on while its writer cell is empty, ends with a comma,
    // or the next one names its lib in parentheses.
    if (!last || !writer || last.endsWith(",") || writer.startsWith("(")) {
      if (!last) rows.push(writer);
      else if (writer) rows[rows.length - 1] = `${last} ${writer}`;
    } else {
      rows.push(writer);
    }
  }

  return rows;
};

test("35. Every writer of a customer record has one answer at the closed " +
  "address, as its row of the table says.", async (t) => {
  quiet(t);

  await t.test("the table has no row without its test here", () => {
    assert.deepEqual([...tableRows()].sort(), Object.keys(ROWS).sort());
  });
  for (const [row, run] of Object.entries(ROWS)) {
    if (typeof run === "function") {
      await t.test(row, (s) => {
        quiet(s);

        return run(s);
      });
    } else {
      await t.test(row, run, () => assert.fail(run.todo));
    }
  }
});

const VFF = groupOf("vff");
const MEMBER = "member.one@example.com";
const ny = (day, h = 0, m = 1) => instant(day, h, m, "America/New_York");
const ROUNDS = ["2026-11-22", "2026-12-06", "2026-12-20"];

// A $1,000 round of vff for each of ROUNDS, each earning its host $100,
// with OLD the host and Pat a member too. The first two close before
// the window, so the first's reward is due in it. The third closes
// when `closeLast()` is called, so the second's reward is due only
// then. -> { rounds, closeLast }
const hostedRounds = async (w) => {
  await setGroupHost(w.stores, "vff", OLD, { now: later(-DAY) });
  await saveCustomer(w.stores, { ...await getCustomer(w.stores, OLD),
    memberGroup: { id: "vff", joinedAt: later(-DAY).toISOString(),
      via: "farm" } });
  await saveCustomer(w.stores, { email: MEMBER, name: "Member One",
    memberGroup: { id: "vff", joinedAt: later(-DAY).toISOString(),
      via: "code" } });

  for (const [i, round] of ROUNDS.entries()) {
    await saveOrder(w.stores, {
      id: `NFF-2611-R${i}AAAA`, status: "paid",
      submittedAt: "2026-11-01T12:00:00.000Z",
      customer: { email: MEMBER, name: "Member One" },
      lines: [{ sku: SKU, label: "Whole", qty: 1, unitPrice: 1000,
        lineTotal: 1000 }],
      totals: { total: 100_000 },
      payments: [{ amount: 100_000, via: "square" }],
      refunds: [],
      group: { key: "vff", round, viaCode: true },
    }, later(-DAY));
  }

  const close = async (round) => (await closeRound(w.stores, VFF, round,
    { now: ny(round), terms })).round;

  return {
    rounds: [await close(ROUNDS[0]), await close(ROUNDS[1])],
    closeLast: () => close(ROUNDS[2]),
  };
};
const REWARD = 10_000;

test("36. A group whose `host` is the old address names the new one once " +
  "the job ends, with one `host.set` line, and a reward granted at any cut " +
  "or after lands once at the new address, never at the old.", async (t) => {
  quiet(t);

  await inEachWindow(t, hostedRounds, async (w, where, _answer, hosted) => {
    const [one, two] = hosted.rounds;

    await settleReward(w.stores, VFF, one, two,
      { now: later(MINUTE), mail: w.box.mail, env: ENV });
    await finish(w);
    assert.equal((await getGroupRecord(w.stores, "vff"))?.host, NEW,
      `${where}: the host is NEW`);
    assert.equal((await balances(w.stores, NEW)).credit,
      HELD.credit + REWARD, `${where}: the reward once at NEW`);
    assert.equal((await balances(w.stores, OLD)).credit, 0,
      `${where}: nothing at OLD`);

    // A rerun writes no second line, and a stranger signs up at OLD.
    await asFarm(w, { when: later(2 * HOUR) });
    await accountAt(w, OLD, "Alex Newcomer");

    const three = await hosted.closeLast();

    await settleReward(w.stores, VFF, two, three,
      { now: later(3 * HOUR), mail: w.box.mail, env: ENV });

    const hostLines = (await auditLog(w.stores, "vff"))
      .filter((line) => line.action === "host.set");

    assert.equal(hostLines.length, 1, `${where}: one host.set line`);
    assert.equal((await balances(w.stores, NEW)).credit,
      HELD.credit + 2 * REWARD, `${where}: the later reward at NEW`);
    assert.equal((await balances(w.stores, OLD)).credit, SAM_HELD.credit,
      `${where}: nothing of it to the stranger at OLD`);

    const roster = (await groupMembers(w.stores, "vff")).map((m) => m.email);

    assert.equal(roster.filter((e) => e === NEW).length, 1,
      `${where}: the roster names NEW once`);
    assert.ok(!roster.includes(OLD), `${where}: and never OLD`);
    holdsNone(JSON.stringify([...await auditLog(w.stores, "vff"),
      ...await joinLog(w.stores, "vff")]), [OLD, NEW],
    `${where}: the logs`);
  });
});

// The jobs run on `stores` at `when`.
const jobsOn = (w, stores, when) => {
  w.time(when);

  return runJobs(stores, { now: when, realNow: when, env: ENV,
    mail: w.box.mail });
};

test("25, the whole alert. No row, field or line of any rename alert, as " +
  "mailed, stored or logged, gives `customers rename`, and each command " +
  "it gives runs with the key it holds.", async (t) => {
  await t.test("move-refused", async (s) => {
    const lines = logsOf(s);
    const w = await world(s);

    await saveCustomer(w.stores, { email: OTHER, name: "Sam" });
    await asFarm(w, { stores: takenOverAt(w.stores, pathOf(), "record",
      async () => {
        await w.stores.customers.set(`credit/${OLD}`, null);
        await w.stores.customers.set(
          (await import("../netlify/functions/lib/credit.mjs"))
            .creditKey(OLD), {
            ...await (await import("../netlify/functions/lib/credit.mjs"))
              .getLedger(w.stores, OLD),
            movingTo: OTHER, movingSince: NOW.toISOString(),
          });
      }) });
    wholeAlert(w, "job.rename.move-refused", lines);
  });

  await t.test("stale-mark", async (s) => {
    const lines = logsOf(s);
    const w = await world(s);

    await markedBefore(w, "gone");
    await accountAt(w, OLD, "Alex Newcomer");
    await jobsAt(w, later(20 * MINUTE));
    wholeAlert(w, "job.rename.stale-mark", lines);
  });

  await t.test("tries", async (s) => {
    const lines = logsOf(s);
    const w = await world(s);
    const broken = {
      ...w.stores, orders: faultyStore(w.stores.orders, () => "throw"),
    };

    await asFarm(w, { stores: broken });
    for (let n = 1; n <= 8 && !recordOf(w.stores)?.parked; n += 1) {
      await jobsOn(w, broken, later(n * 15 * MINUTE));
    }
    wholeAlert(w, "job.rename.tries", lines);
  });

  await t.test("stuck", async (s) => {
    const lines = logsOf(s);
    const w = await world(s);

    await asFarm(w, { stores: cutAt(w.stores, pathOf(), "cart", "throw") });
    await w.stores.customers.delete(customerKey(OLD));
    await jobsAt(w, later(2 * HOUR));
    wholeAlert(w, "job.rename.stuck", lines);
  });

  await t.test("mark_cleared", async (s) => {
    const lines = logsOf(s);
    const w = await world(s);

    await markedBefore(w, "gone");
    await jobsAt(w, later(20 * MINUTE));
    await jobsAt(w, later(2 * HOUR));
    assert.ok(alertsOf(w, "rename.mark_cleared").length > 0);
    wholeAlert(w, "rename.mark_cleared", lines);
  });
});

const NONE = { credit: 0, giftCard: 0 };

// The balance GET /api/me offers a session at `email`, signed in just
// now. -> { credit, giftCard }
const shownAt = async (w, email, when) => {
  const session = await createSession(w.stores, email, { now: when });
  const me = await from(authApi, "GET", "/api/me", null, w, when,
    { session });

  assert.equal(me.status, 200, `GET /api/me at ${email}`);

  return { credit: me.body?.credit ?? 0, giftCard: me.body?.giftCard ?? 0 };
};

// What each band shows: the new address's own between `record` and
// `freeze`, none from `freeze` until `drop-ledger` is done, the
// moving mark included, and the new ledger whole after.
const SHOWN = { before: NONE, moving: NONE, after: HELD };

test("30, the balance shown. The account page and checkout offer what a " +
  "spend can use in each band: from `freeze` until `drop-ledger` is " +
  "done $0 at both addresses, the `movingFrom` mark included, between " +
  "`record` and `freeze` the new address's own balance, and after " +
  "`drop-ledger` the new ledger whole.", async (t) => {
  quiet(t);

  const bands = new Set();

  await inEachWindow(t, () => null, async (w, cut) => {
    const band = bandOf(w);
    const where = `${cut}, ${band}`;
    const when = later(MINUTE);

    bands.add(band);
    assert.deepEqual(await shownAt(w, NEW, when), SHOWN[band],
      `${where}: shown at NEW`);
    assert.deepEqual(await shownAt(w, OLD, when), NONE,
      `${where}: shown at OLD`);
  });
  assert.deepEqual([...bands].sort(), ["after", "before", "moving"],
    "a window in each band");
});

const GRANT = 500;

// The farm's `credit grant <email> --amount 5`. -> its error's words,
// or null
const grantTo = (w, email) => grantCommand([email], {
  stores: w.stores, out: () => {},
  flags: { amount: String(GRANT / 100), "reason-text": "A thank you" },
}).then(() => null, (error) => error.message);

test("26, a farm grant. The farm's credit grant to the old address in the " +
  "window is granted at the new one outside the band, and refused in " +
  "the band (from `freeze` until `drop-ledger` is done) with " +
  "`LedgerMoving`'s words and nothing written (criterion 30, " +
  "2026-12-16). Once the jobs finish the new address holds it once, a " +
  "refused grant given again there, and the old address nothing.",
async (t) => {
  quiet(t);

  const bands = new Set();

  await inEachWindow(t, () => null, async (w, where) => {
    const band = bandOf(w);
    const before = snapshot(w.stores);
    const refused = await grantTo(w, OLD);

    bands.add(band);
    if (band === "moving") {
      assert.match(String(refused), /^The credit of \S+ is moving\b/,
        `${where}: refused in the band with LedgerMoving's words`);
      assert.match(String(refused), /Nothing changed\./,
        `${where}: nothing changed`);
      assert.equal(snapshot(w.stores), before, `${where}: nothing written`);
      await finish(w);
      // The farm gives it again where the account now stands: once the
      // job ends the old address is free (criterion 29).
      assert.equal(await grantTo(w, NEW), null, `${where}: given again`);
    } else {
      assert.equal(refused, null, `${where}: granted outside the band`);
      await finish(w);
    }
    assert.equal((await balances(w.stores, NEW)).credit, HELD.credit + GRANT,
      `${where}: at NEW, once`);
    assert.deepEqual(await balances(w.stores, OLD), NONE,
      `${where}: nothing at OLD`);
  });
  assert.ok(bands.has("moving") && bands.size > 1,
    "windows in the band and outside it");
});

test("30, the moving mark. `freeze` marks the new ledger `movingFrom` the " +
  "old address's hash, never the address, at every cut that leaves it.",
async (t) => {
  quiet(t);

  let marked = 0;

  await inEachWindow(t, () => null, async (w, where) => {
    const fresh = w.stores.customers.data.get(creditKey(NEW));

    if (!fresh?.movingFrom) return;
    marked += 1;
    assert.equal(fresh.movingFrom, addressHash(OLD), `${where}: the hash`);
    holdsNone(JSON.stringify(fresh), [OLD], `${where}: the new ledger`);
  });
  assert.ok(marked > 0, "some cut leaves the mark");
});
