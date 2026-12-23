// Criteria tests for phase 6 of #1044, part three: the address in the
// window of an account's deletion (docs/resumable-jobs.md, "Account
// deletion and its gift cards", criteria 22 to 27, 2026-12-16).
// Criteria 2 to 21 are test/job-deletion.test.mjs and -2, whose headers
// name the seams. Beyond those:
// - "Closed" is read from the stores as criterion 22 defines it (kit
//   `closedNow`): a live deletion record whose `start` has passed,
//   `land` running included, or parked `no-secret`. A window is any
//   cut of Pat's deletion, at any of its writes, by a refused write or
//   a lost answer, that leaves the address closed.
// - A session is read as GET /api/me reads it (sessionFrom). A link is
//   asked for through POST /api/auth/request and followed through POST
//   /api/auth/verify. Whether the `auth` scrub has deleted an earlier
//   link is read from the auth store, `token/<sha-256 of its token>`,
//   just before it is followed, and the words are the sign-in page's
//   for the reason the verify answer gives
//   (assets/scripts/login/main.js).
// - A checkout is POST /api/orders. One in flight is a request whose
//   first read of the ledger, or whose payment at Square, waits until
//   the deletion has run to its cut. "Nothing charged" is Square never
//   asked for a payment.
// - The farm's commands are the calls bin/nff makes: lib/admin.mjs for
//   `customers`, bin/giftcards.mjs for `giftcards claim`, bin/jobs.mjs
//   for `jobs`. A refusal is thrown or returned as `message`.
// - An invite is the invite page's POST /api/invite/request for an
//   invite the farm made (lib/invites.mjs `addInvite`), and a join link
//   the join page's POST /api/join/request for a group's join token.
// - A Venmo payment is POST /api/orders at stage `create`, then the
//   browser's return at stage `capture`, on the recorded PayPal fake.
//   "Never captured" is PayPal never asked to capture. The jobs' rescue
//   is not reached: the fake reads every order as one nobody approved,
//   and no approved read is recorded.
// - The farm's refund is lib/admin.mjs `refundOrder`, the call
//   `orders refund` makes, and its record `job/refund/<order id>`. A
//   dashboard refund is the recorded webhook delivery
//   (test/giftcard-sales.mjs).
//
// Written from the document, before the job was built, by an agent that
// does not build it. What each test expects is the contract.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { handle as account } from "../netlify/functions/account.mjs";
import { handle as contact } from "../netlify/functions/contact.mjs";
import { handle as invite } from "../netlify/functions/invite.mjs";
import { handle as join } from "../netlify/functions/join.mjs";
import { handle as news } from "../netlify/functions/news.mjs";
import {
  mergeCustomer, refundOrder, removeCustomer, renameCustomer, setCustomer,
  showCustomer,
} from "../netlify/functions/lib/admin.mjs";
import {
  createSession, requestLink, sessionKey,
} from "../netlify/functions/lib/auth.mjs";
import {
  CREDIT, GIFT_CARD, creditBalance, getLedger, grantCredit, markTold,
} from "../netlify/functions/lib/credit.mjs";
import * as recordedPaypal from "../netlify/functions/lib/fake-paypal.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import {
  getGroupRecord, joinTokenOf, setGroupCode, setGroupHost,
} from "../netlify/functions/lib/groups.mjs";
import {
  addInvite, checkInvite,
} from "../netlify/functions/lib/invites.mjs";
import { requestJoin } from "../netlify/functions/lib/join.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  customerKey, getCustomer, getOrder, listCheckouts, ordersFor, refundsOf,
  saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { setCount } from "../netlify/functions/lib/stock.mjs";
import {
  cardMails, dashboardRefund, paypalRefund, quiet,
} from "./giftcard-sales.mjs";
import { SKU, TZ, body, emailed, env as shopEnv, item } from
  "./giftcard-world.mjs";
import {
  NO_SECRET, ROTATED, cliEnv, farm, jobsCli,
} from "./job-cardsend-kit.mjs";
import {
  ALREADY, BEA, FINAL, HOUR, MINUTE, NOW, PAT, ROBIN, addressed, alertsOf,
  ask, askLink, askedThenRotated, asCustomer, asFarm, closedNow, cookieId,
  cutAfterEnd, cutAt, cutWrite, cuts, deletionLettersTo, faultyStoreOf,
  follow, gone, inEachWindow, isTombstone, jobsAt, keyOf, later, mailTo,
  moneyKept, paidAround, parkedOnTries, patOrder, pathOf, placeAt,
  realCommands, recordOf, sessionAt, textOf, tokenTo, tombstoneAt, world,
} from "./job-deletion-kit.mjs";
import { followedTo } from "./job-deletion-moves.mjs";
import { faultyStore, snapshot } from "./job-kit.mjs";

const AMOUNT = 30_000;
// Today's words (the section's, pinned from today's code).
const CLOSING = "Your account is being deleted, so we couldn't take " +
  "this order. Nothing was charged.";
const NEUTRAL = {
  retryable: true,
  message: "We couldn't reach our payment system. Nothing was charged. " +
    "Please try again in a moment.",
};
const closingWords = (email) => `The credit of ${email} is closing with ` +
  "its account. Nothing changed.";
const LINK_WORDS = {
  expired: "That sign-in link expired. Ask for a new one below.",
  unknown: "That sign-in link was already used or isn't valid. Ask for " +
    "a new one below.",
};
const LOGIN = readFileSync(new URL("../assets/scripts/login/main.js",
  import.meta.url), "utf8").replace(/"\s*\+\s*"/g, "");

// Every store but the jobs store, whose record and marks are the job's.
const domain = (w) => {
  const { jobs, ...rest } = w.stores;

  return jobs ? snapshot(rest) : snapshot(w.stores);
};
const kept = (w) => {
  const { customers, auth, orders } = w.stores;

  return snapshot({ customers, auth, orders });
};

// Whether the address takes links: asked for one, does it go?
const takesLinks = async (w, when) => {
  const sent = mailTo(w).length;
  const asked = await askLink(w, PAT.email, when);

  assert.deepEqual([asked.status, asked.body], [200, { ok: true }],
    "today's answer to a link request");

  return mailTo(w).length > sent;
};

// An earlier link followed: it signs no one in, and answers in the
// page's words for where it stands.
const earlierLink = async (w, token, where, when = later(MINUTE)) => {
  const stands = await w.stores.auth.get(`token/${createHash("sha256")
    .update(token).digest("hex")}`);
  const reason = stands ? "expired" : "unknown";
  const answer = await follow(w, token, when);

  assert.deepEqual([answer.status, answer.body],
    [200, { ok: false, reason }], `${where}: ${reason}`);
  assert.ok(LOGIN.includes(`${reason}: "${LINK_WORDS[reason]}"`),
    `${where}: the page says "${LINK_WORDS[reason]}"`);
  assert.equal(cookieId(answer), null, `${where}: no one signed in`);
};

// The help messages kept, as the contact form stores them.
const messagesOf = (w) => [...w.stores.customers.data]
  .filter(([key]) => key.startsWith("messages/")).map(([, m]) => m);

// The jobs run until the deletion ends, as they would over a day.
const finish = async (w, { env = cliEnv } = {}) => {
  for (const hours of [1, 2, 3, 5, 8]) {
    if (recordOf(w.stores)?.end) break;
    await jobsAt(w, later(hours * HOUR + MINUTE), { env });
  }
};

// Today's answer to a farm command, thrown or returned: its words.
const wordsOf = (promise) => promise.then((value) => value?.message ?? null,
  (error) => error.message);

// Resend and Square that are never to be reached.
const offline = new Proxy({}, {
  get: () => async () => {
    throw new Error("offline");
  },
});

// Each farm command of `commands` answered in today's `LedgerClosing`
// words, and nothing changed since `before`.
const closedToAll = async (w, where, commands, before) => {
  for (const [name, run] of Object.entries(commands)) {
    assert.equal(await wordsOf(run()), closingWords(PAT.email),
      `${where}: customers ${name}`);
  }
  assert.equal(domain(w), before, `${where}: nothing changed`);
};

// The farm's rename and merge of `from` into `to` at `when`, with
// Resend and Square offline.
const renameOffline = (w, from, to, when) => renameCustomer(w.stores, from,
  to, {
    apply: true, by: "farmhand", env: cliEnv, now: when,
    mail: w.box.mail, square: offline, news: offline,
  });
const mergeOffline = (w, from, to, when) => mergeCustomer(w.stores, from,
  to, {
    apply: true, by: "farmhand", env: cliEnv, now: when,
    square: offline, news: offline,
  });

test("22. The address is closed from the moment `start`'s waits pass " +
  "until the job ends, `land` running included, or parked `no-secret`. " +
  "Before " +
  "that it is open and the account whole. The drop branch's end opens it " +
  "with the account kept, a parked record keeps it closed, and once the " +
  "job ends otherwise the address is free.", async (t) => {
  quiet(t);

  await t.test("`start` passed: closed, until the job ends", (s) =>
    inEachWindow(s, { run: async (w, where) => {
      // Criterion 25: a run stopped once `drop-ledger` had started,
      // with neither the record nor the ledger standing and no `ending`
      // written, is ended `finished` by the next jobs run. Every other
      // cut is resumed to `done` (the base, How a run ends).
      const cut = recordOf(w.stores);
      const late = !cut?.ending && Boolean(cut?.steps?.["drop-ledger"]
        ?.startedAt) && !(await getCustomer(w.stores, PAT.email))
        && ((ledger) => !ledger || isTombstone(ledger))(w.stores.customers
          .data.get(`credit/${keyOf()}`));

      assert.equal(await takesLinks(w, later(MINUTE)), false,
        `${where}: closed`);
      await finish(w);

      const { status, reason } = recordOf(w.stores)?.end ?? {};

      if (late) {
        assert.deepEqual([status, reason], ["ended", "finished"],
          `${where}: ended finished`);
      } else {
        assert.equal(status, "done", `${where}: done (${reason})`);
      }
      assert.equal(await takesLinks(w, later(10 * HOUR)), true,
        `${where}: free once done`);
    } }));

  await t.test("`start` not passed: open, the account whole",
    async (s) => {
      const w = await world(s, { amount: AMOUNT });

      // Refused as the record takes `start`'s answer (its `state`): the
      // record live, `start` not passed (criterion 22).
      await asCustomer(w, {
        stores: faultyStoreOf(w.stores, "jobs", (method, key, value) =>
          key === pathOf() && (value?.state ?? null) !== null),
      }).catch(() => null);
      assert.ok(recordOf(w.stores) && !recordOf(w.stores).end,
        "a live record");
      assert.equal(recordOf(w.stores).state ?? null, null,
        "`start` not passed");
      assert.equal(await takesLinks(w, later(MINUTE)), true, "open");
      assert.equal((await sessionAt(w.stores, w.session.id, later(MINUTE)))
        ?.email, PAT.email, "the account whole there");
    });

  await t.test("parked: closed", async (s) => {
    const w = await askedThenRotated(s, AMOUNT);

    assert.equal(recordOf(w.stores)?.parked?.reason, "secret-changed");
    assert.equal(await takesLinks(w, later(2 * HOUR)), false, "closed");
    await jobsAt(w, later(26 * HOUR), { env: ROTATED });
    assert.equal(await takesLinks(w, later(27 * HOUR)), false,
      "still closed while parked");
  });

  await t.test("parked `no-secret`: closed with nothing deleted, the farm " +
    "still written to, a second request told", async (s) => {
    const w = await world(s, { amount: AMOUNT });
    const first = await ask(w, { env: NO_SECRET });

    assert.equal(first.message, FINAL, "told the account is going");
    assert.equal(recordOf(w.stores)?.parked?.reason, "no-secret");
    assert.equal(await takesLinks(w, later(MINUTE)), false, "no sign-in");
    assert.equal(await sessionAt(w.stores, w.session.id, later(MINUTE)),
      null, "the session signed out");

    const { asked, square } = counting();
    const order = await placeAt(w, guestOrder(), later(2 * MINUTE),
      { square });

    assert.deepEqual([order.status, order.data], [503, NEUTRAL], "no order");
    assert.equal(asked.payments, 0, "nothing charged");

    const sent = await postTo(contact, "/api/contact", {
      name: "Pat Example", email: PAT.email, message: "Is it gone?",
    }, w, later(3 * MINUTE));

    assert.equal(sent.status, 200, "a help message taken");
    assert.ok(messagesOf(w).some((m) => m.email === PAT.email), "and kept");

    const again = await ask(w, { env: NO_SECRET, when: later(4 * MINUTE) });

    assert.deepEqual([again.status, again.message], [409, ALREADY],
      "a second request");
    assert.ok(await getCustomer(w.stores, PAT.email), "nothing deleted");
    assert.ok(await getLedger(w.stores, PAT.email), "the ledger whole");

    // Resumed with a wait found then: the job ends, the account kept.
    await saveOrder(w.stores, patOrder("NFF-2610-WAIT", { status: "paid" }),
      later(5 * MINUTE));
    await jobsCli(w, "resume", ["deletion", keyOf()], { when: later(HOUR) });
    assert.ok(recordOf(w.stores)?.end, "ended on the wait");
    assert.ok(await getCustomer(w.stores, PAT.email), "the account kept");
    assert.equal(await takesLinks(w, later(2 * HOUR)), true, "open again");
  });

  await t.test("the drop branch: open, the account kept", async (s) => {
    const w = await world(s, { amount: AMOUNT });

    await asCustomer(w, { stores: cutAt(w.stores, "cards", "throw") });
    await saveOrder(w.stores, patOrder("NFF-2610-OPEN", { status: "paid" }),
      later(30 * MINUTE));
    await jobsAt(w, later(HOUR + MINUTE));
    assert.ok(recordOf(w.stores)?.end, "dropped");
    assert.ok(await getCustomer(w.stores, PAT.email), "the account kept");
    assert.equal(await takesLinks(w, later(2 * HOUR)), true, "open");
  });
});

// A sign-in link and a group join link to Pat, made before the window.
// -> their tokens
const earlierLinks = async (w) => {
  const link = await requestLink(w.stores, { email: PAT.email },
    { now: NOW, env: cliEnv, mail: w.box.mail });

  await setGroupCode(w.stores, "vff", { code: "GYM-2026", now: NOW });

  const token = await joinTokenOf(w.stores, "vff", { now: NOW });
  const asked = await requestJoin(w.stores, {
    token, email: PAT.email, firstName: "Pat", lastName: "Example",
    news: false,
  }, { now: NOW, env: cliEnv, mail: w.box.mail });

  assert.equal(asked.ok, true, "the join link goes");

  return {
    "a sign-in link": new URL(link.url).searchParams.get("token"),
    "a group join link": tokenTo(w),
  };
};

// `stores` whose first read of `key` waits for `act()`.
const pausedAt = (stores, key, act) => {
  let done = false;
  const wait = async (k) => {
    if (!done && k === key) {
      done = true;
      await act();
    }
  };

  return {
    ...stores,
    customers: {
      ...stores.customers,
      get: async (k, ...rest) => {
        await wait(k);

        return stores.customers.get(k, ...rest);
      },
      getTagged: async (k, ...rest) => {
        await wait(k);

        return stores.customers.getTagged(k, ...rest);
      },
    },
  };
};

// Square, counting the payments it is asked for.
const counting = () => {
  const asked = { payments: 0 };

  return {
    asked,
    square: {
      ...recordedSquare,
      createPayment: async (...args) => {
        asked.payments += 1;

        return recordedSquare.createPayment(...args);
      },
    },
  };
};

// A client address of its own for each request: the contact form's
// limit (5 a client in 10 minutes, kept per instance) counts every
// window's posts at one pinned time otherwise.
let clients = 0;
const nextIp = () => {
  clients += 1;

  return `10.0.${Math.floor(clients / 250)}.${(clients % 250) + 1}`;
};

// POST /api/<path> from the browser, `cookie` its session when given.
const postTo = (handle, path, data, w, when, cookie = null) => {
  w.time(when);

  return handle(new Request(`https://x${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "sec-fetch-site": "same-origin",
      ...(cookie ? { cookie: `nff_session=${cookie}` } : {}),
    },
    body: JSON.stringify(data),
  }), { stores: w.stores, env: shopEnv, now: when, mail: w.box.mail,
    ip: nextIp() })
    .then(async (res) => ({
      status: res.status, body: await res.json().catch(() => null),
    }));
};

const guestOrder = (email = PAT.email) => body([item(SKU)], 3_000, {
  customer: { email },
});

test("23. While the address is closed, nothing new is made there, and " +
  "each way in is answered in today's words.", async (t) => {
  quiet(t);

  await t.test(`a second deletion request: "${ALREADY}", and only there`,
    async (s) => {
      let told = 0;

      await inEachWindow(s, { run: async (w, where) => {
        // A cut whose answer was lost after the `auth` scrub's delete of
        // the session landed leaves no session to ask from: signed out.
        const standing = Boolean(await w.stores.auth.get(
          sessionKey(w.session.id)));
        const again = await ask(w, { when: later(MINUTE) });

        assert.deepEqual([again.status, again.message],
          standing ? [409, ALREADY] : [401, undefined],
          `${where}: the second request`);
        told += standing ? 1 : 0;

        w.time(later(MINUTE));

        const res = await account(new Request(
          "https://x/api/account/orders", {
            headers: { cookie: `nff_session=${w.session.id}` },
          }), { stores: w.stores, env: cliEnv, now: later(MINUTE) });

        assert.equal(res.status, 401, `${where}: elsewhere signed out`);
        assert.ok(!JSON.stringify(await res.json()).includes(ALREADY),
          `${where}: not told elsewhere`);
      } });
      assert.ok(told > 0, "some window has a session to ask from");
    });

  await t.test("a session at the address: signed out", (s) => inEachWindow(s,
    { setup: (w) => createSession(w.stores, PAT.email, { now: NOW }),
      run: async (w, where, other) => {
        for (const id of [w.session.id, other.id]) {
          assert.equal(await sessionAt(w.stores, id, later(MINUTE)), null,
            `${where}: signed out`);
        }
      } }));

  await t.test("a sign-in link asked for it: today's answer, nothing sent",
    (s) => inEachWindow(s, { run: async (w, where) => {
      assert.equal(await takesLinks(w, later(MINUTE)), false,
        `${where}: nothing sent`);
    } }));

  await t.test("an earlier link, a group join's included: expired while " +
    "it stands, already used once scrubbed", (s) => inEachWindow(s, {
    setup: earlierLinks,
    run: async (w, where, tokens) => {
      for (const [what, token] of Object.entries(tokens)) {
        await earlierLink(w, token, `${where}: ${what}`);
      }
    },
  }));

  await t.test(`a checkout from Pat's session, in flight: "${CLOSING}"`,
    async (s) => {
      // Each cut of the deletion, run while the checkout waits on its
      // first read of the ledger.
      let windows = 0;

      for (const { n, mode } of await cuts(AMOUNT)) {
        const w = await world(s, { amount: AMOUNT });
        const { asked, square } = counting();

        await setCount(w.stores, SKU, 20);

        const before = await ordersFor(w.stores, PAT.email);
        const answer = await placeAt(w, body([item(SKU)], 0, {
          customer: { email: PAT.email },
          use: { giftCard: true }, payment: { method: "credit" },
        }), later(MINUTE), {
          session: w.session, square,
          stores: pausedAt(w.stores, `credit/${keyOf()}`, () => asCustomer(
            w, { stores: cutWrite(w.stores, n, mode) }).catch(() => null)),
        });

        if (!closedNow(w)) continue;
        windows += 1;

        const where = `cut at write ${n} (${mode})`;

        assert.deepEqual([answer.status, answer.data],
          [422, { errors: { payment: CLOSING } }], `${where}: the answer`);
        assert.equal(asked.payments, 0, `${where}: nothing charged`);
        assert.deepEqual(await ordersFor(w.stores, PAT.email), before,
          `${where}: nothing recorded`);
      }
      assert.ok(windows > 0, "some cut leaves the address closed");
    });

  await t.test("a checkout naming it with no session for it: today's " +
    "neutral 503", (s) => inEachWindow(s, {
    setup: async (w) => {
      await setCount(w.stores, SKU, 20);
      await saveCustomer(w.stores, { email: BEA.email, name: BEA.name });

      return createSession(w.stores, BEA.email, { now: NOW });
    },
    run: async (w, where, bea) => {
      for (const [who, session] of [["a guest", null], ["Bea", bea]]) {
        const { asked, square } = counting();
        const was = kept(w);
        const answer = await placeAt(w, guestOrder(), later(MINUTE),
          { session, square });

        assert.deepEqual([answer.status, answer.data], [503, NEUTRAL],
          `${where}: ${who}, nothing said of an account`);
        assert.equal(asked.payments, 0, `${where}: ${who}, nothing charged`);
        assert.equal(kept(w), was,
          `${where}: ${who}, nothing recorded, no customer record made`);
      }
      await finish(w);

      const after = await placeAt(w, guestOrder(), later(10 * HOUR));

      assert.equal(after.status, 200, `${where}: taken once the job ends`);
    },
  }));

  await t.test("the farm's claims and commands: today's `LedgerClosing` " +
    "words", (s) => inEachWindow(s, {
    setup: async (w) => {
      await saveCustomer(w.stores, { email: BEA.email, name: BEA.name });

      return (await issueCard(w.stores, { amount: 2_000, now: NOW })).card;
    },
    run: async (w, where, card) => {
      const when = later(MINUTE);
      const before = domain(w);
      const claimed = await farm(w, "claim", [card.number], {
        flags: { to: PAT.email }, when,
      });

      assert.equal(claimed.failed, true, `${where}: giftcards claim`);
      assert.ok(claimed.text.includes(closingWords(PAT.email)),
        `${where}: giftcards claim, in today's words`);

      const commands = {
        set: () => setCustomer(w.stores, PAT.email, { phone: "401-555-0199" }),
        rename: () => renameOffline(w, PAT.email, ROBIN.email, when),
        merge: () => mergeOffline(w, PAT.email, BEA.email, when),
        delete: () => removeCustomer(w.stores, PAT.email, { by: "farmhand" }),
      };

      await closedToAll(w, where, commands, before);
      // Today's answer: the record, or, where a cut lost the answer to
      // its delete after it landed, today's words for none.
      assert.equal(await wordsOf(showCustomer(w.stores, PAT.email)),
        await getCustomer(w.stores, PAT.email) ? null : "No such customer.",
        `${where}: customers show answers as today`);
    },
  }));

  await t.test("the farm's `groups set <key> host=` naming it: today's " +
    "`LedgerClosing` words, nothing written", (s) => inEachWindow(s, {
    run: async (w, where) => {
      const before = snapshot(w.stores);

      // The command runs lib/groups.mjs `setGroupHost`.
      assert.equal(await wordsOf(setGroupHost(w.stores, "vff", PAT.email,
        { now: later(MINUTE) })), closingWords(PAT.email),
      `${where}: groups set vff host=`);
      assert.equal(snapshot(w.stores), before, `${where}: nothing written`);
      assert.equal((await getGroupRecord(w.stores, "vff"))?.host ?? null, null,
        `${where}: no host set`);
    },
  }));

  await t.test("a rename or a merge into it: `LedgerClosing`, nothing " +
    "changed", (s) => inEachWindow(s, {
    setup: (w) => saveCustomer(w.stores, { email: BEA.email, name: BEA.name }),
    run: async (w, where) => {
      const when = later(MINUTE);
      const before = domain(w);
      const commands = {
        "rename to it": () => renameOffline(w, BEA.email, PAT.email, when),
        "merge into it": () => mergeOffline(w, BEA.email, PAT.email, when),
      };

      await closedToAll(w, where, commands, before);
    },
  }));

  await t.test("a deletion of it while its rename is live: the rename " +
    "lands first, then the deletion, at every cut of the rename",
  async (s) => {
    const renamePath = `job/rename/${keyOf()}`;
    const rename = (w, stores) => renameCustomer(stores, PAT.email,
      ROBIN.email, {
        apply: true, by: "farmhand", runner: "cli", env: cliEnv, now: NOW,
        mail: w.box.mail, square: offline, news: offline,
      }).catch(() => null);
    const counting = await world(s, { amount: AMOUNT });
    const writes = [];
    const logged = Object.fromEntries(Object.entries(counting.stores)
      .map(([name, store]) => [name, !(store?.data instanceof Map) ? store
        : faultyStore(store, (method, key) => {
          writes.push(`${method} ${name} ${key}`);

          return null;
        })]));
    let live = 0;

    await rename(counting, logged);

    // The rename's `record` write, the new record made. A cut before it,
    // or a throw at it, leaves nothing at the new address: the address
    // stays open (the rename's criterion 23) and the rename ends
    // `unstarted` (its criterion 22).
    const record = writes.indexOf(
      `create customers ${customerKey(ROBIN.email)}`) + 1;

    assert.ok(record > 0, "the rename makes the new record");
    for (let n = 1; n <= writes.length; n += 1) {
      for (const mode of ["throw", "lose"]) {
        const w = await world(s, { amount: AMOUNT });
        const where = `rename cut at write ${n} (${mode})`;
        const unstarted = n < record || (n === record && mode === "throw");

        await rename(w, cutWrite(w.stores, n, mode));

        const moving = w.stores.jobs.data.get(renamePath);

        // Only a cut that leaves the rename live is this case.
        if (!moving || moving.end) continue;
        live += 1;

        // Its old record deleted with the answer lost: `recall` ends it
        // `finished` (the rename's criterion 28).
        const finished = Boolean(moving.steps?.["drop-record"]?.startedAt
          && !(await getCustomer(w.stores, PAT.email))
          && await getCustomer(w.stores, ROBIN.email));

        const asked = await wordsOf(asFarm(w, { when: later(MINUTE) }));

        // Past `PAGE_GRACE`, when the jobs end an unstarted rename.
        if (unstarted) await jobsAt(w, later(20 * MINUTE));
        await finish(w);
        // The deletion of the new address the first one followed the
        // account to (criterion 29).
        for (const hours of [9, 10, 12, 15]) {
          if (unstarted || recordOf(w.stores, ROBIN.email)?.end) break;
          await jobsAt(w, later(hours * HOUR + MINUTE));
        }

        const ledger = await getLedger(w.stores, ROBIN.email);
        const end = w.stores.jobs.data.get(renamePath)?.end;

        assert.notEqual(asked, ALREADY, `${where}: the deletion not refused`);
        if (unstarted) {
          // An open address: deleted as any is, the money onto new
          // cards, and the rename ended `unstarted` with nothing moved.
          assert.deepEqual([end?.status, end?.reason], ["ended", "unstarted"],
            `${where}: the rename ended unstarted`);
          assert.equal(await getCustomer(w.stores, ROBIN.email), null,
            `${where}: no account at the new address`);
          assert.equal(await creditBalance(w.stores, ROBIN.email,
            later(9 * HOUR), GIFT_CARD), 0,
          `${where}: no money at the new address`);
          await moneyKept(w, where);
        } else {
          assert.deepEqual([end?.status, end?.reason ?? null],
            finished ? ["ended", "finished"] : ["done", null],
            `${where}: the rename landed`);
          // The account taken away: the deletion followed it to the new
          // address and deleted it there (criterion 29).
          await followedTo(w, where, { from: PAT.email, to: ROBIN.email,
            by: "farm", amount: AMOUNT });
        }
        assert.deepEqual([ledger?.movingTo, ledger?.movingFrom,
          ledger?.closing].map((mark) => mark ?? null), [null, null, null],
        `${where}: its ledger not frozen`);
        assert.ok(recordOf(w.stores)?.end, `${where}: then the deletion ended`);
        // Ended by whichever job ended the account at the address: the
        // deletion where the rename never started, the rename where it
        // took the account away.
        gone(w, where, { by: unstarted ? "deletion" : "rename" });
      }
    }
    assert.ok(live > 0, "some cut leaves the rename live");
  });

  await t.test("a Farm News signup: today's answer, nothing written or sent",
    (s) => inEachWindow(s, { run: async (w, where) => {
      const was = kept(w);
      const sent = mailTo(w).length;
      const answer = await postTo(news, "/api/news/subscribe",
        { email: PAT.email, firstName: "Pat" }, w, later(MINUTE));

      assert.deepEqual([answer.status, answer.body], [200, { ok: true }],
        `${where}: today's answer`);
      assert.equal(kept(w), was, `${where}: nothing written`);
      assert.equal(mailTo(w).length, sent, `${where}: nothing sent`);
    } }));

  await t.test("an invite or a group's join link followed with it: " +
    "today's 200, nothing sent, the invite unused", (s) => inEachWindow(s, {
    setup: async (w) => {
      const made = await addInvite(w.stores, "free-delivery",
        { now: NOW, env: cliEnv });

      await setGroupCode(w.stores, "vff", { code: "GYM-2026", now: NOW });

      return {
        invited: new URL(made.url).searchParams.get("t"),
        joining: await joinTokenOf(w.stores, "vff", { now: NOW }),
      };
    },
    run: async (w, where, { invited, joining }) => {
      const asks = [
        ["the invite", invite, "/api/invite/request",
          { token: invited, email: PAT.email }],
        ["the join link", join, "/api/join/request", {
          token: joining, email: PAT.email, firstName: "Pat",
          lastName: "Example", news: false,
        }],
      ];

      for (const [what, handle, path, data] of asks) {
        const sent = mailTo(w).length;
        const answer = await postTo(handle, path, data, w, later(MINUTE));

        assert.deepEqual([answer.status, answer.body], [200, { ok: true }],
          `${where}: ${what}, today's answer`);
        assert.equal(mailTo(w).length, sent, `${where}: ${what}, nothing sent`);
      }
      assert.equal((await checkInvite(w.stores, invited,
        { now: later(2 * MINUTE) })).ok, true, `${where}: the invite unused`);
    },
  }));

  await t.test("a help message from it and a card bought for it: kept as " +
    "today", (s) => inEachWindow(s, {
    setup: (w) => setCount(w.stores, SKU, 20),
    run: async (w, where) => {
      const when = later(MINUTE);
      const sent = await postTo(contact, "/api/contact", {
        name: "Pat Example", email: PAT.email, message: "Is it gone?",
      }, w, when);
      const bought = await placeAt(w, body([item(SKU),
        emailed(50, { to: "Pat Example", email: PAT.email })], 8_000, {
        customer: { email: BEA.email },
      }), when);

      assert.equal(sent.status, 200, `${where}: the message taken`);
      assert.equal(bought.status, 200, `${where}: Bea's card bought`);
      await finish(w);

      assert.ok(messagesOf(w).some((m) => m.email === PAT.email),
        `${where}: the message kept`);
      assert.equal((await getOrder(w.stores, bought.data.orderId)).lines
        .find((l) => l.giftCard)?.giftCard?.email, PAT.email,
      `${where}: Bea's order keeps the address Bea typed`);
      assert.equal(cardMails(w.box.sent).filter((m) => addressed(m,
        PAT.email)).length, 1, `${where}: the card sent to that inbox`);
    },
  }));
});

// PayPal, counting the captures it is asked for.
const capturing = () => {
  const asked = { captures: 0 };

  return {
    asked,
    paypal: {
      ...recordedPaypal,
      captureOrder: async (...args) => {
        asked.captures += 1;

        return recordedPaypal.captureOrder(...args);
      },
    },
  };
};

// Pat's $30 Venmo checkout from Pat's session, begun before `act()`,
// its `checkout/` record written once `act()` has run, as a request in
// flight writes it. -> { payload, paypalOrderId }
const venmoAround = async (w, act, paypal) => {
  await setCount(w.stores, SKU, 20);

  let reached;
  let release;
  let held = false;
  const arrived = new Promise((resolve) => {
    reached = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const orders = {
    ...w.stores.orders,
    set: async (key, ...rest) => {
      if (!held && key.startsWith("checkout/")) {
        held = true;
        reached();
        await gate;
      }

      return w.stores.orders.set(key, ...rest);
    },
  };
  const payload = body([item(SKU)], 3_000, {
    customer: { email: PAT.email },
  });
  const pending = placeAt(w, {
    ...payload, payment: { method: "venmo", stage: "create" },
  }, NOW, { session: w.session, paypal, stores: { ...w.stores, orders } });

  await Promise.race([arrived, pending]);
  await act();
  release();

  const made = await pending;

  assert.equal(made.status, 200, "the Venmo payment begun");

  return { payload, paypalOrderId: made.data.paypalOrderId };
};

// The browser's return from Venmo, its capture. -> the answer
const venmoReturn = (w, begun, when, paypal) => placeAt(w, {
  ...begun.payload, payment: {
    method: "venmo", stage: "capture", paypalOrderId: begun.paypalOrderId,
  },
}, when, { session: w.session, paypal });

// A checkout naming the closed address gets criterion 23's answer: a
// request signed in as it `CLOSING`, any other the neutral 503.
const refusedAsClosed = (answer, where) => {
  const closing = answer.status === 422
    && answer.data?.errors?.payment === CLOSING;
  const neutral = answer.status === 503
    && isDeepStrictEqual(answer.data, NEUTRAL);

  assert.ok(closing || neutral,
    `${where}: criterion 23's answer, not ${answer.status}`);
};

const STORE_CREDIT = {
  amount: 1_000, from: { group: "vff", round: "2026-09-27", kind: "host" },
  now: NOW, timeZone: TZ,
};

// Pat's $30 order, fulfilled: no open order for `start` to wait on.
// With `credit`, $10 of it store credit and $20 by card, and with
// `venmo`, paid by Venmo. -> the stored order
const fulfilled = async (w, { credit = false, venmo = false } = {}) => {
  await setCount(w.stores, SKU, 20);
  if (credit) await grantCredit(w.stores, PAT.email, STORE_CREDIT);

  const payload = body([item(SKU)], credit ? 2_000 : 3_000, {
    customer: { email: PAT.email }, ...(credit ? { use: { credit } } : {}),
  });
  const venmoPaid = async () => {
    const made = await placeAt(w, {
      ...payload, payment: { method: "venmo", stage: "create" },
    }, NOW, { session: w.session, paypal: recordedPaypal });

    return placeAt(w, {
      ...payload, payment: {
        method: "venmo", stage: "capture",
        paypalOrderId: made.data.paypalOrderId,
      },
    }, NOW, { session: w.session, paypal: recordedPaypal });
  };
  const placed = venmo ? await venmoPaid()
    : await placeAt(w, payload, NOW, { session: w.session });

  assert.equal(placed.status, 200, JSON.stringify(placed.data));

  const order = await getOrder(w.stores, placed.data.orderId);

  await saveOrder(w.stores, { ...order, status: "fulfilled" }, NOW);

  return getOrder(w.stores, order.id);
};

// `bin/nff orders refund <id>`, its error left to the jobs.
const farmRefund = (w, id, when) => {
  w.time(when);

  return refundOrder(w.stores, id, {
    now: when, env: cliEnv, square: recordedSquare, paypal: recordedPaypal,
  }).catch(() => null);
};

// Pat's deletion of the world's money, cut at `step`, around a Venmo
// payment begun before it. -> { w, asked, paypal, begun }
const venmoCut = async (s, step) => {
  const w = await world(s, { amount: AMOUNT });
  const { asked, paypal } = capturing();
  const begun = await venmoAround(w, () => asCustomer(w, {
    stores: cutAt(w.stores, step, "throw"),
  }), paypal);

  return { w, asked, paypal, begun };
};

// A fulfilled order of Pat's paid in part from the balance, then Pat's
// deletion cut at `step`. -> { w, order }
const refundCut = async (s, step) => {
  const w = await world(s, { amount: AMOUNT });
  const order = await fulfilled(w, { credit: true });

  await asCustomer(w, { stores: cutAt(w.stores, step, "throw") });

  return { w, order };
};

const PHASE_7 = "the refund job (phase 7) tries the balance part again";

test("24. Money in the window, as today's `forgetCustomer` handles it: a " +
  "card payment landing for a checkout begun before the window is " +
  "recorded, taking the drop branch before `email` and standing after. " +
  "A Venmo payment is never captured while the address is closed. A " +
  "refund's card part goes back as today and its balance part waits on " +
  "the closing ledger, and a dashboard refund is recorded on the order. " +
  "The balance's gift card money goes on new cards while its store " +
  "credit ends, to the cent.", async (t) => {
  quiet(t);

  await t.test("before `email`: the drop branch", async (s) => {
    const w = await world(s, { amount: AMOUNT });
    const paid = await paidAround(w, () => asCustomer(w, {
      stores: cutAt(w.stores, "cards", "throw"),
    }));

    assert.equal(paid.status, 200, "the order recorded");
    assert.equal((await getOrder(w.stores, paid.data.orderId))?.status,
      "paid");
    await jobsAt(w, later(HOUR + MINUTE));
    assert.ok(await getCustomer(w.stores, PAT.email), "the account kept");
    assert.equal((await getLedger(w.stores, PAT.email)).closing, undefined,
      "the ledger reopened");
    assert.equal(deletionLettersTo(w), 1, "one kept email");
    assert.equal(await takesLinks(w, later(2 * HOUR)), true,
      "the address open again");
  });

  await t.test("after `email`: the order stands, the deletion goes on",
    async (s) => {
      const w = await world(s, { amount: AMOUNT });
      const paid = await paidAround(w, () => asCustomer(w, {
        stores: cutAt(w.stores, "email", "throw"),
      }));

      assert.equal(paid.status, 200, "the order recorded");
      await finish(w);
      assert.equal(recordOf(w.stores)?.end?.status, "done", "deleted");
      assert.equal(await getCustomer(w.stores, PAT.email), null,
        "the account gone");
      assert.equal((await getOrder(w.stores, paid.data.orderId))?.status,
        "paid", "the order stands for the farm to fulfil");
      assert.equal(deletionLettersTo(w), 1, "one email, the codes");
      await moneyKept(w, "after email");
    });

  await t.test("a Venmo payment met before `email`: never captured " +
    "while closed, the drop branch, and the next return captures",
  async (s) => {
    const { w, asked, paypal, begun } = await venmoCut(s, "cards");

    assert.ok(closedNow(w), "the address closed");
    refusedAsClosed(await venmoReturn(w, begun, later(MINUTE), paypal),
      "the return");
    assert.equal(asked.captures, 0, "nothing captured while closed");
    assert.deepEqual(await ordersFor(w.stores, PAT.email), [],
      "nothing recorded");
    await jobsAt(w, later(HOUR + MINUTE));
    assert.ok(recordOf(w.stores)?.end, "dropped");
    assert.ok(await getCustomer(w.stores, PAT.email), "the account kept");

    const back = await venmoReturn(w, begun, later(2 * HOUR), paypal);

    assert.equal(back.status, 200, "the next return captures, as today");
    assert.equal(asked.captures, 1, "once");
    assert.equal((await getOrder(w.stores, back.data.orderId))?.status,
      "paid", "and records the order");
  });

  await t.test("a Venmo payment met after `email`: its `checkout/` record " +
    "scrubbed, never captured", async (s) => {
    const { w, asked, paypal, begun } = await venmoCut(s, "email");

    refusedAsClosed(await venmoReturn(w, begun, later(MINUTE), paypal),
      "the return");
    await finish(w);
    assert.equal(recordOf(w.stores)?.end?.status, "done", "deleted");
    assert.ok(!(await listCheckouts(w.stores)).some((c) =>
      c.order?.customer?.email === PAT.email), "its checkout record gone");
    await venmoReturn(w, begun, later(10 * HOUR), paypal);
    assert.equal(asked.captures, 0, "never captured");
    assert.deepEqual(await ordersFor(w.stores, PAT.email), [],
      "nothing recorded");
  });

  await t.test("the farm's refund after `email`: the card part back, the " +
    "balance part tried again and refused once the ledger is gone",
  { todo: PHASE_7 }, async (s) => {
    const { w, order } = await refundCut(s, "email");

    const ledger = () => JSON.stringify(w.stores.customers.data
      .get(`credit/${keyOf()}`));
    const was = ledger();

    await farmRefund(w, order.id, later(MINUTE));
    assert.equal(ledger(), was, "nothing back on the closing ledger");
    await finish(w);
    for (const hours of [9, 10, 11]) {
      await jobsAt(w, later(hours * HOUR + MINUTE));
    }
    assert.equal(recordOf(w.stores)?.end?.status, "done", "deleted");
    assert.ok(refundsOf(await getOrder(w.stores, order.id))
      .some((r) => r.amount === 2_000), "the card part back, as today");
    assert.equal(w.stores.jobs.data.get(`job/refund/${order.id}`)?.parked
      ?.reason, "refused-late", "the balance part refused before it moves");
    await moneyKept(w, "the refund");
  });

  await t.test("the farm's refund met by the drop branch: the balance " +
    "part goes back to the reopened ledger", { todo: PHASE_7 },
  async (s) => {
    const { w, order } = await refundCut(s, "cards");
    await farmRefund(w, order.id, later(MINUTE));
    await saveOrder(w.stores, patOrder("NFF-2610-OPEN", { status: "paid" }),
      later(30 * MINUTE));
    for (const hours of [1, 2, 3]) {
      await jobsAt(w, later(hours * HOUR + MINUTE));
    }
    assert.ok(await getCustomer(w.stores, PAT.email), "the account kept");
    assert.equal(await creditBalance(w.stores, PAT.email, later(4 * HOUR),
      CREDIT), 1_000, "the balance part back on the ledger");
  });

  for (const [what, venmo, refund] of [["Square", false, dashboardRefund],
    ["PayPal", true, paypalRefund]]) {
    await t.test(`a refund made in ${what}'s dashboard: recorded on the ` +
      "order, closing nothing", (s) => inEachWindow(s, {
      setup: (w) => fulfilled(w, { venmo }),
      run: async (w, where, order) => {
        await refund({ stores: w.stores, order }, 1_000, w.box.mail);

        const noted = await getOrder(w.stores, order.id);

        assert.equal(refundsOf(noted).filter((r) => r.amount === 1_000)
          .length, 1, `${where}: recorded on the order`);
        assert.equal(noted.status, "fulfilled", `${where}: closing nothing`);
        await finish(w);
        assert.ok(recordOf(w.stores)?.end, `${where}: the deletion ended`);
        assert.equal(refundsOf(await getOrder(w.stores, order.id)).length, 1,
          `${where}: still recorded`);
      },
    }));
  }

  await t.test("the balance: gift card money on new cards, store credit " +
    "ended, to the cent", (s) => inEachWindow(s, {
    setup: (w) => grantCredit(w.stores, PAT.email, {
      amount: 1_500, from: { group: "vff", round: "2026-09-27",
        kind: "host" }, now: NOW, timeZone: TZ,
    }),
    run: async (w, where) => {
      await finish(w);
      assert.ok(recordOf(w.stores)?.end, `${where}: ended`);
      await moneyKept(w, where);
      for (const kind of [CREDIT, GIFT_CARD]) {
        assert.equal(await creditBalance(w.stores, PAT.email,
          later(10 * HOUR), kind), 0, `${where}: no ${kind} left`);
      }
    },
  }));
});

test("25. A deletion whose `drop-ledger` landed with its answer lost is " +
  "ended `finished` by the next jobs run with nothing more done, so the " +
  "job never deletes anything made at the address after it ends.",
async (t) => {
  quiet(t);

  const w = await world(t, { amount: AMOUNT });
  await asCustomer(w, { stores: cutAfterEnd(w.stores, `credit/${keyOf()}`) })
    .catch(() => null);
  tombstoneAt(w.stores.customers, `credit/${keyOf()}`, "deletion",
    "the ledger's end landed");
  assert.equal(recordOf(w.stores)?.end ?? null, null, "the job open");

  // A stranger signs up at the freed address.
  await saveCustomer(w.stores, {
    email: PAT.email, name: "Alex Newcomer", firstName: "Alex",
  });

  const theirs = await createSession(w.stores, PAT.email,
    { now: later(5 * MINUTE) });

  await grantCredit(w.stores, PAT.email, {
    amount: 700, from: { group: "vff", round: "2026-09-27", kind: "host" },
    now: later(5 * MINUTE), timeZone: TZ,
  });
  // Their grant already told them, so the jobs' own notice of it has
  // nothing to change: what follows is the deletion's alone.
  await markTold(w.stores, PAT.email, "vff/2026-09-27/host",
    later(5 * MINUTE));

  // The deletion's own `credit-closed/` mark, hashed, is swept once
  // CLOSED_MS has passed (lib/credit.mjs): it is no record of theirs.
  const theirsOnly = () => JSON.stringify(JSON.parse(domain(w))
    .map(([store, entries]) => [store, entries
      .filter(([key]) => !key.startsWith("credit-closed/"))]));
  const left = theirsOnly();

  await jobsAt(w, later(15 * MINUTE));
  assert.deepEqual([recordOf(w.stores)?.end?.status,
    recordOf(w.stores)?.end?.reason], ["ended", "finished"]);
  await asFarm(w, { when: later(HOUR), resume: true }).catch(() => null);
  await jobsCli(w, "resume", ["deletion", keyOf()], { when: later(2 * HOUR) });
  await jobsAt(w, later(3 * HOUR));
  assert.equal(theirsOnly(), left, "the stranger's records untouched");
  assert.equal((await sessionAt(w.stores, theirs.id, later(3 * HOUR)))
    ?.email, PAT.email, "their session");
  assert.equal(await creditBalance(w.stores, PAT.email, later(3 * HOUR),
    CREDIT), 700, "their balance, to the cent");
});

// Each run of `text` that is `email` with some characters starred.
const MASKED = /[^\s()<>"',;]*\*[^\s()<>"',;]*/g;
const masksOf = (text, email) => [...String(text).matchAll(MASKED)]
  .map(([run]) => run.replace(/[.:]+$/, ""))
  .filter((run) => run.length === email.length
    && [...run].every((c, i) => c === "*" || c === email[i]));

// The jobs' commands an alert may give, each taking the key alone.
const KEYED = new Set(["jobs stuck", "jobs resume", "jobs drop"]);

// The one alert of `kind`, held to criterion 26. Pat's address is long
// enough that masking twice differs: maskText over pat*****ing@exa*****com
// masks "ing@exa" again, giving pat********@********com.
const heldTo26 = (w, kind) => {
  const alerts = alertsOf(w, kind);

  assert.equal(alerts.length, 1, `${kind}: one alert`);

  const text = textOf(alerts[0]);
  const masks = masksOf(text, PAT.email);
  const known = realCommands();

  assert.ok(text.includes(keyOf()), `${kind}: names the key`);
  assert.ok(masks.length > 0, `${kind}: names ${maskEmail(PAT.email)}`);
  assert.deepEqual([...new Set(masks)], [maskEmail(PAT.email)],
    `${kind}: masked once, in the standard form`);
  assert.ok(!text.toLowerCase().includes(PAT.email), `${kind}: never whole`);
  assert.doesNotMatch(text, /\b30,?000\b/, `${kind}: money in dollars`);
  for (const [, command, name] of text.matchAll(
    /bin\/nff ([a-z-]+ [a-z-]+)(?: ([a-z-]+))?/g)) {
    assert.ok(known.has(command), `${kind}: bin/nff ${command} is real`);
    assert.ok(KEYED.has(command), `${kind}: bin/nff ${command} takes the key`);
    if (command !== "jobs stuck") {
      assert.equal(name, "deletion", `${kind}: ${command} deletion <key>`);
    }
  }
};

// `bin/nff jobs resume deletion <key>`, the key alone. -> what it said
const resumed = async (w, when, envOf = cliEnv) => {
  const said = await jobsCli(w, "resume", ["deletion", keyOf()],
    { when, envOf });

  assert.doesNotMatch(said.text, /cannot rebuild/, "the key is enough");

  return said;
};

// `stuck`'s guide, the section's words.
const STUCK = "This deletion stopped before it closed the account's " +
  "ledger, and no record holds its address, so the jobs cannot finish it.";
const STUCK_STEPS = ["bin/nff jobs stuck",
  "bin/nff customers forget <email> --apply --resume",
  "bin/nff jobs drop deletion"];

// Whether each of `runs` is in `text`, in that order.
const inOrder = (text, runs) => runs.map((run) => text.indexOf(run))
  .every((at, n, all) => at >= 0 && (n === 0 || at > all[n - 1]));

test("26. Every alert of the job names the key and the address masked " +
  "exactly once in the standard form, gives money in dollars, is raised " +
  "once per park per cause, and gives only commands that exist, each " +
  "taking the key alone, but `stuck`, which fires only for a deletion " +
  "the farm began for an address on no record and names no address.",
async (t) => {
  await t.test("no-secret", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });

    await asCustomer(w, { env: NO_SECRET });
    await jobsAt(w, later(HOUR + MINUTE), { env: NO_SECRET });
    heldTo26(w, "job.deletion.no-secret");
    await resumed(w, later(2 * HOUR));
    assert.equal(recordOf(w.stores)?.end?.status, "done",
      "resumed by key once the secret is set");
  });

  await t.test("secret-changed", async (s) => {
    quiet(s);

    const w = await askedThenRotated(s, AMOUNT);

    await jobsAt(w, later(2 * HOUR + MINUTE), { env: ROTATED });
    heldTo26(w, "job.deletion.secret-changed");
    await resumed(w, later(3 * HOUR), ROTATED);
  });

  await t.test("stuck: the farm's deletion of an address on no record, " +
    "stopped before `close`", async (s) => {
    quiet(s);

    const w = await world(s);

    // No customer record and no ledger hold the address.
    for (const [key, value] of [...w.stores.customers.data]) {
      if (JSON.stringify(value).toLowerCase().includes(PAT.email)) {
        w.stores.customers.data.delete(key);
      }
    }
    assert.equal(await getCustomer(w.stores, PAT.email), null);
    await asFarm(w, { stores: cutAt(w.stores, "square-profiles", "throw") })
      .catch(() => null);
    assert.ok(recordOf(w.stores) && !recordOf(w.stores).end,
      "stopped before `close`");
    for (const hours of [1, 2, 3]) {
      await jobsAt(w, later(hours * HOUR + 2 * MINUTE));
    }

    const alerts = alertsOf(w, "job.deletion.stuck");

    assert.equal(alerts.length, 1, "one alert");

    const text = textOf(alerts[0]);

    assert.ok(text.includes(keyOf()), "names the key");
    assert.ok(text.includes("square-profiles"), "and the step");
    assert.deepEqual(masksOf(text, PAT.email), [], "no address, masked");
    assert.ok(!text.toLowerCase().includes(PAT.email), "or whole");
    assert.ok(text.includes(STUCK), "its guide");
    assert.ok(inOrder(text, STUCK_STEPS), "its three steps, in order");

    const known = realCommands();

    for (const [, command] of text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)) {
      assert.ok(known.has(command), `bin/nff ${command} is real`);
    }
  });


  await t.test("tries", async (s) => {
    quiet(s);

    // The scrubs of Pat's messages fail every try.
    const w = await parkedOnTries(s, AMOUNT, { square: recordedSquare });

    assert.equal(recordOf(w.stores)?.parked?.reason, "tries");
    heldTo26(w, "job.deletion.tries");
    // The guide's steps, read from its "What to do": the detail's
    // `rerun` row above it names the resume too.
    const told = textOf(alertsOf(w, "job.deletion.tries")[0]);
    const guide = told.slice(told.indexOf("What to do"),
      told.indexOf("Open the", told.indexOf("What to do")));

    assert.ok(guide.length > 0, "a guide");
    assert.ok(inOrder(guide, [
      "bin/nff jobs stuck", "bin/nff jobs resume deletion",
      "bin/nff jobs drop deletion",
    ]), "stuck, resume, drop, in that order");
    await resumed(w, later(10 * HOUR));
  });
});

test("27. Once the job ends, a sign-up at the address makes a new, empty " +
  "account, and no link or session from before opens it.", async (t) => {
  quiet(t);

  let ended = 0;

  await inEachWindow(t, {
    setup: async (w) => ({
      other: await createSession(w.stores, PAT.email, { now: NOW }),
      tokens: await earlierLinks(w),
    }),
    run: async (w, where, { other, tokens }) => {
      await finish(w);
      if (recordOf(w.stores)?.end?.status !== "done") return;
      ended += 1;

      const when = later(10 * HOUR);
      const sent = mailTo(w).length;

      await askLink(w, PAT.email, when);
      assert.equal(mailTo(w).length, sent + 1, `${where}: a sign-up link`);

      const signed = await follow(w, tokenTo(w), when);
      const fresh = await sessionAt(w.stores, cookieId(signed), when);

      assert.equal(fresh?.email, PAT.email, `${where}: signed up`);
      assert.equal(fresh.customer.firstName ?? null, null,
        `${where}: a new account`);
      assert.deepEqual(await ordersFor(w.stores, PAT.email), [],
        `${where}: no orders`);
      for (const kind of [CREDIT, GIFT_CARD]) {
        assert.equal(await creditBalance(w.stores, PAT.email, when, kind), 0,
          `${where}: no ${kind}`);
      }
      for (const id of [w.session.id, other.id]) {
        assert.equal(await sessionAt(w.stores, id, when), null,
          `${where}: an old session opens nothing`);
      }
      for (const [what, token] of Object.entries(tokens)) {
        const late = await follow(w, token, when);

        assert.notEqual(late.body?.ok, true, `${where}: ${what} dead`);
        assert.equal(cookieId(late), null, `${where}: ${what}, no session`);
      }
    },
  });
  assert.ok(ended > 0, "some window ends done");
});
