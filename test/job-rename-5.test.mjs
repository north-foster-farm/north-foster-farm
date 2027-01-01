// Criteria tests for phase 3 of #1044, round 3: the old address in the
// window (docs/resumable-jobs.md, "Email change and the farm's rename",
// "The old address in the window"), criteria 23, 24 and 26 to 29 as
// they stand from 2026-12-16 (26 and 27 tightened that day), and 25's
// amendment. Criteria 2 to 22 and 25 are test/job-rename.test.mjs to
// -4, and 20's amendment, 25's extension and 30 to 32 are -6, whose
// headers name the seams.
//
// Written from the document by an agent that does not build it. What
// each test expects is the contract. The seams, beyond the document's
// words and those files':
// - "Closed" is read from the stores as criterion 23 defines it (kit
//   `closedNow`): a window is any cut, at any write of the customer's
//   change, by a refused write or a lost answer, that leaves OLD
//   closed.
// - A sign-in or sign-up link is asked for through POST
//   /api/auth/request, a session is read as GET /api/me reads it, a
//   help message from the contact form (POST /api/contact), an order
//   through POST /api/orders, and the farm's claim through
//   lib/giftcard-claims.mjs `claimCard`, which `giftcards claim` runs.
// - The session of the request that followed the change's link is the
//   one whose cookie the verify request carries.
// - A gift card is bought through POST /api/orders with an emailed card
//   line, and found as `giftcard/<number>` in the orders store by the
//   order id it names.
// - A group join's link is asked for through lib/join.mjs
//   `requestJoin`, which the join page's POST /api/join/request runs,
//   and Farm News through POST /api/news/subscribe.
// - The farm's `customers` commands are the lib/admin.mjs calls
//   bin/nff makes, a refusal thrown or returned as `message`.
// - Whether `auth` has deleted an earlier link is read from the auth
//   store, `token/<sha-256 of its token>`, just before it is
//   followed. The words are the sign-in page's for the reason the
//   verify answer gives (assets/scripts/login/main.js).
// - Criterion 28 stands as ruled on 2026-12-16 in round 5 of #1081
//   (docs/resumable-jobs.md, Changes): the recall clears the rename's
//   own tag. The farm's `jobs resume` is the bin/nff command
//   (job-cardsend-kit `jobsCli`), and the stale-mark alert is "Site
//   alert: job.rename.stale-mark".

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { handle as contact } from "../netlify/functions/contact.mjs";
import { handle as news } from "../netlify/functions/news.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  RENAME_BUSY, forgetCustomer, mergeCustomer, removeCustomer,
  setCustomer, showCustomer,
} from "../netlify/functions/lib/admin.mjs";
import {
  createSession, requestLink,
} from "../netlify/functions/lib/auth.mjs";
import { creditKey, getLedger } from "../netlify/functions/lib/credit.mjs";
import { claimCard } from "../netlify/functions/lib/giftcard-claims.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import {
  joinTokenOf, setGroupCode,
} from "../netlify/functions/lib/groups.mjs";
import { requestJoin } from "../netlify/functions/lib/join.mjs";
import {
  customerKey, getCustomer, getOrder, ordersFor, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { setCount } from "../netlify/functions/lib/stock.mjs";
import { cardMails, quiet } from "./giftcard-sales.mjs";
import { emailed } from "./giftcard-world.mjs";
import { jobsCli } from "./job-cardsend-kit.mjs";
import { ENV as SHOP, SKU, STOCK } from "./job-checkout-kit.mjs";
import { faultyStore, snapshot } from "./job-kit.mjs";
import {
  ENV, HELD, HOUR, MINUTE, NEW, NOW, OLD, OTHER, accountAt, addressed,
  alertsOf, asFarm, askChange, askLink, balances, bandOf, closedNow, cookieId,
  endLost, follow, inEachWindow, isTombstone, jobsAt, keyOf, later, mailTo,
  orderAt, pathOf, recordOf, sessionAt, standing, textOf, tokenTo,
  tombstoneAt, world,
} from "./job-rename-kit.mjs";
import { cutAt, takenOverAt } from "./job-steps.mjs";
import { followedTo } from "./job-deletion-moves.mjs";

const NONE = { credit: 0, giftCard: 0 };
// Today's words for an address taken: asked in Settings, and the
// farm's (admin.renameCustomer).
const ASK_TAKEN = "That email address already exists. For additional " +
  "support, [contact us].";
// A ledger mid-move (lib/credit.mjs LedgerMoving), for the farm's
// merge into it.
const movingWords = (email) => `The credit of ${email} is moving to ` +
  "another address. Finish that move first. Nothing changed.";
const takenWords = (email) => `${email} already has an account. ` +
  "Nothing changed.";
const CARD_CENTS = 5_000;

// Today's words for an earlier sign-in link (criterion 24), by the
// reason the verify answer gives: before `auth`, while the link
// stands, and once `auth` has deleted it.
const LINK_WORDS = {
  expired: "That sign-in link expired. Ask for a new one below.",
  unknown: "That sign-in link was already used or isn't valid. Ask for " +
    "a new one below.",
};
const LOGIN = readFileSync(new URL("../assets/scripts/login/main.js",
  import.meta.url), "utf8").replace(/"\s*\+\s*"/g, "");

// An earlier link to OLD followed in the window: it signs no one in
// and answers, in the page's words, for where it stands.
const earlierLink = async (w, token, where) => {
  const stands = await w.stores.auth.get(`token/${createHash("sha256")
    .update(token).digest("hex")}`);
  const reason = stands ? "expired" : "unknown";
  const answer = await follow(w, { token, when: later(MINUTE) });

  assert.deepEqual([answer.status, answer.body],
    [200, { ok: false, reason }], `${where}: ${reason}`);
  assert.ok(LOGIN.includes(`${reason}: "${LINK_WORDS[reason]}"`),
    `${where}: the page says "${LINK_WORDS[reason]}"`);
  assert.equal(cookieId(answer), null, `${where}: no one signed in`);
};

// The stores' records, for "nothing changed".
const stored = (w) => {
  const { customers, auth, orders } = w.stores;

  return snapshot({ customers, auth, orders });
};

const linksTo = (w, email) => mailTo(w, email).length;

// Whether OLD takes a link: asked, does one go there?
const takesLinks = async (w, when) => {
  const sent = linksTo(w, OLD);
  const asked = await askLink(w, OLD, when);

  assert.deepEqual([asked.status, asked.body], [200, { ok: true }],
    "today's answer to a link request");

  return linksTo(w, OLD) > sent;
};

test("23. The old address is closed from the moment the new record " +
  "stands until the job ends. Before that it is open and the account " +
  "whole there. A record that ends, `unstarted`, refused or done, opens " +
  "the address again, and a parked one keeps it closed.", async (t) => {
  await t.test("cut before the new record: open", async (s) => {
    quiet(s);

    const w = await world(s);
    let cut = false;
    const customers = faultyStore(w.stores.customers, (method, key) => {
      if (cut || key !== customerKey(NEW)) return null;
      cut = true;

      return "throw";
    });

    assert.equal((await askChange(w)).status, 200);
    await follow(w, { stores: { ...w.stores, customers } });
    assert.ok(cut && recordOf(w.stores), "a record, no new record");
    assert.equal(await takesLinks(w, later(MINUTE)), true, "open");
    assert.equal((await sessionAt(w.stores, w.session.id))?.email, OLD,
      "the account whole there");
    await jobsAt(w, later(11 * MINUTE));
    assert.equal(recordOf(w.stores)?.end?.reason, "unstarted");
    assert.equal(await takesLinks(w, later(12 * MINUTE)), true,
      "open once ended unstarted");
  });

  await t.test("cut once the new record stands: closed, then open once " +
    "done", async (s) => {
    quiet(s);

    const w = await world(s);

    assert.equal((await askChange(w)).status, 200);
    await follow(w, { stores: cutAt(w.stores, pathOf(), "record", "throw") });
    assert.equal(await closedNow(w), true, "the window");
    assert.equal(await takesLinks(w, later(MINUTE)), false, "closed");
    await jobsAt(w, later(15 * MINUTE));
    assert.equal(recordOf(w.stores)?.end?.status, "done");
    assert.equal(await takesLinks(w, later(16 * MINUTE)), true,
      "open once done");
  });

  await t.test("parked: closed", async (s) => {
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
    assert.equal(recordOf(w.stores)?.parked?.reason, "move-refused");
    assert.equal(await takesLinks(w, later(MINUTE)), false, "closed");
    await jobsAt(w, later(HOUR));
    assert.equal(await takesLinks(w, later(HOUR + MINUTE)), false,
      "still closed while parked");
  });

  await t.test("refused: open", async (s) => {
    quiet(s);

    const w = await world(s);
    const key = customerKey(NEW);
    let reads = 0;
    // A sign-up at NEW between `start` and `record`: Pat's rename is
    // refused at `record`.
    const customers = {
      ...w.stores.customers,
      get: async (k, ...rest) => {
        if (k === key && (reads += 1) === 2) {
          await saveCustomer(w.stores, { email: NEW, name: "Lee Stranger" });
        }

        return w.stores.customers.get(k, ...rest);
      },
    };

    await asFarm(w, { stores: { ...w.stores, customers } });
    assert.ok(recordOf(w.stores)?.end, "the record ended, refused");
    assert.equal(await takesLinks(w, later(MINUTE)), true, "open");
  });
});

test("24. While the address is closed, nothing new is made there: a link " +
  "asked for it gets today's answer and nothing is sent, an earlier link " +
  "signs no one in and answers in today's words for where it stands, " +
  "expired before `auth` and already used after, a session for it as " +
  "signed out, " +
  "and only the session that followed the change's link moves to the new " +
  "address. Once the job ends, signing in at the new address works.",
async (t) => {
  quiet(t);

  const answers = [];

  await t.test("in every window", async (s) => {
    await inEachWindow(s, async (w) => {
      const other = await createSession(w.stores, OLD, { now: NOW });
      const link = await requestLink(w.stores, { email: OLD },
        { now: NOW, env: ENV, mail: w.box.mail });

      return { other, token: new URL(link.url).searchParams.get("token") };
    }, async (w, where, answer, { other, token }) => {
      answers.push(answer.body);
      assert.equal(await takesLinks(w, later(MINUTE)), false,
        `${where}: nothing sent`);

      await earlierLink(w, token, `${where}: an earlier link`);
      assert.equal(await sessionAt(w.stores, other.id, later(MINUTE)), null,
        `${where}: another session signed out`);
      assert.equal((await sessionAt(w.stores, w.session.id, later(MINUTE)))
        ?.email, NEW, `${where}: the change's session at NEW`);
      assert.ok([null, "chick"].includes((await getCustomer(w.stores, OLD))
        ?.avatar ?? null), `${where}: no new account made at OLD`);

      await jobsAt(w, later(15 * MINUTE));

      const sent = linksTo(w, NEW);

      await askLink(w, NEW, later(16 * MINUTE));
      assert.equal(linksTo(w, NEW), sent + 1, `${where}: a link to NEW`);

      const signed = await follow(w, {
        token: tokenTo(w, NEW), when: later(16 * MINUTE),
      });

      assert.equal((await sessionAt(w.stores, cookieId(signed),
        later(17 * MINUTE)))?.email, NEW, `${where}: signed in at NEW`);
      assert.deepEqual(await balances(w.stores, NEW), HELD,
        `${where}: NEW to the cent`);
      assert.deepEqual(await balances(w.stores, OLD), NONE,
        `${where}: OLD to the cent`);
    });
  });

  await t.test("the page's words for a change cut in the window", {
    todo: "wording awaits James (choice I)",
  }, () => {
    assert.ok(answers.length > 0);
    assert.fail("no wording approved yet");
  });
});

// POST /api/contact, written as `email`.
const helpFrom = async (w, email, when) => {
  const res = await contact(new Request("https://x/api/contact", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({
      name: "Pat Example", email, message: "Where is my order?",
    }),
  }), { stores: w.stores, env: SHOP, now: when, mail: w.box.mail });

  return res.status;
};

const cardsOf = (w) => [...w.stores.orders.data]
  .filter(([key]) => /^giftcard\/\d{4}-\d{3}$/.test(key))
  .map(([, v]) => v);

// The farm's own inboxes, whose notices are not the customer's.
const FARM = [SHOP.FARM_NOTIFICATIONS_EMAIL, SHOP.DEV_NOTIFICATIONS_EMAIL];

const messagesOf = (w) => [...w.stores.customers.data]
  .filter(([key]) => key.startsWith("messages/")).map(([, v]) => v);

test("26. Every lookup that names a closed address resolves to the " +
  "current one: a guest order placed with it is recorded at the new " +
  "address, while its answer, its receipt and every email about it name " +
  "only the address typed, a gift card bought with it as " +
  "buyer or recipient is recorded and sent with the new one, a claim or a " +
  "help message naming it lands at the new one, a balance spent once the " +
  "ledger has moved comes from the new address's ledger, and nothing is " +
  "left at a closed address when the job ends.", async (t) => {
  quiet(t);
  await inEachWindow(t, async (w) => {
    fakeSquare.forgetFake();
    await setCount(w.stores, SKU, STOCK);

    return issueCard(w.stores, {
      amount: CARD_CENTS, buyer: { name: "Bea Buyer", email: OTHER },
      recipient: { name: "Pat Example", email: OLD }, message: "For you",
      deliverOn: null, origin: "farm", now: NOW,
    });
  }, async (w, where, _answer, { card }) => {
    const when = later(MINUTE);
    // Moved already: the balance can be spent at NEW.
    const oldLedger = w.stores.customers.data.get(creditKey(OLD));
    const ledgerMoved = !oldLedger || isTombstone(oldLedger);
    // From `freeze` until `drop-ledger` a claim gets criterion 30's MOVING
    // words (2026-12-16) and lands nowhere. Elsewhere it lands at NEW.
    const moving = bandOf(w) === "moving";
    const atNew = await createSession(w.stores, NEW, { now: when });
    const guest = await orderAt(w, OLD, when);
    const paid = ledgerMoved
      ? await orderAt(w, OLD, later(2 * MINUTE),
        { session: atNew, use: { credit: true } })
      : null;
    // A card bought by Sam for OLD, and one bought by a guest at OLD.
    const forPat = await orderAt(w, OTHER, later(3 * MINUTE), {
      lines: [{ sku: SKU, qty: 1 },
        emailed(50, { to: "Pat Example", email: OLD })],
      claimedTotal: 8_000,
    });
    const fromPat = await orderAt(w, OLD, later(4 * MINUTE), {
      lines: [{ sku: SKU, qty: 1 }, emailed(50)], claimedTotal: 8_000,
    });

    const claimed = await claimCard(w.stores, card.number,
      { email: OLD, now: when });

    assert.equal(claimed?.status === "moving", moving,
      `${where}: the farm's claim ${moving ? "moving" : "taken"}`);
    assert.equal(await helpFrom(w, OLD, when), 200, `${where}: sent`);

    for (const [what, placed] of [["the guest order", guest],
      ["Sam's card", forPat], ["the guest's card", fromPat]]) {
      assert.equal(placed.status, 200, `${where}: ${what} placed`);
      assert.equal((await getOrder(w.stores, placed.data.orderId))?.customer
        .email, what === "Sam's card" ? OTHER : NEW,
      `${where}: ${what} recorded at NEW from its first write`);
      // The answer, which the confirmation page shows, proves nothing
      // about the inbox: it names only the address typed.
      assert.ok(!JSON.stringify(placed.data).includes(NEW),
        `${where}: ${what}'s answer never names NEW`);
      assert.equal(placed.data?.customer?.email ?? null,
        placed.data?.customer ? (what === "Sam's card" ? OTHER : OLD) : null,
        `${where}: ${what}'s answer names the address typed`);
    }

    const cards = cardsOf(w);
    const of = (placed) => cards.find((c) => JSON.stringify(c.order ?? "")
      .includes(placed.data.orderId));

    assert.equal(of(forPat)?.recipient?.email, NEW,
      `${where}: Sam's card recorded for NEW`);
    assert.equal(of(fromPat)?.buyer?.email, NEW,
      `${where}: the guest's card bought by NEW`);
    assert.equal(cardMails(w.box.sent).filter((m) => addressed(m, OLD))
      .length, 0, `${where}: no card emailed to OLD`);
    assert.ok(cardMails(w.box.sent).some((m) => addressed(m, NEW)),
      `${where}: Sam's card emailed to NEW`);
    // Every email to the customer about a guest order goes to the
    // address typed, and none names NEW: recipient, headers or text.
    for (const [what, placed] of [["the guest order", guest],
      ["the guest's card", fromPat]]) {
      // The card itself, sent to its recipient, is the next bullet's.
      const about = w.box.sent.filter((m) => textOf(m)
        .includes(placed.data.orderId) && !FARM.some((a) => addressed(m, a))
        && !cardMails([m]).length);

      assert.ok(about.some((m) => addressed(m, OLD)),
        `${where}: ${what}'s receipt to OLD, as typed`);
      assert.ok(about.every((m) => addressed(m, OLD)),
        `${where}: ${what}'s emails all to OLD`);
      assert.ok(about.every((m) => !JSON.stringify(m).includes(NEW)),
        `${where}: ${what}'s emails never name NEW`);
    }

    await jobsAt(w, later(15 * MINUTE));
    await jobsAt(w, later(40 * MINUTE));

    assert.equal((await getOrder(w.stores, guest.data.orderId))?.customer
      .email, NEW, `${where}: the order at NEW`);
    if (paid) {
      assert.equal(paid.status, 200, `${where}: the balance order placed`);
      assert.equal((await getOrder(w.stores, paid.data.orderId))?.customer
        .email, NEW, `${where}: that order at NEW`);
    }
    assert.deepEqual(await ordersFor(w.stores, OLD), [], `${where}: none OLD`);
    assert.ok(messagesOf(w).every((m) => m.email !== OLD),
      `${where}: the help message at NEW`);
    assert.ok(cardsOf(w).every((c) => c.buyer?.email !== OLD
      && c.recipient?.email !== OLD), `${where}: no card names OLD`);
    assert.deepEqual(await balances(w.stores, NEW), {
      credit: paid ? 0 : HELD.credit,
      giftCard: HELD.giftCard + (moving ? 0 : CARD_CENTS),
    }, `${where}: NEW to the cent, the card claimed there but moving`);
    assert.deepEqual(await balances(w.stores, OLD), NONE,
      `${where}: OLD to the cent`);
    tombstoneAt(w.stores.customers, creditKey(OLD), "rename",
      `${where}: the ledger at OLD`);
  });
});

// Today's answer to a farm command, thrown or returned: its words.
const wordsOf = (promise) => promise.then((value) => value?.message ?? null,
  (error) => error.message);

// Resend and Square that are never to be reached: a command answered
// busy asks neither.
const offline = new Proxy({}, {
  get: () => async () => {
    throw new Error("offline");
  },
});

// A buying group's join link mailed to `email`, as the join page asks
// for it. -> its token
const joinLinkTo = async (w, email) => {
  await setGroupCode(w.stores, "vff", { code: "GYM-2026", now: NOW });

  const token = await joinTokenOf(w.stores, "vff", { now: NOW });
  const asked = await requestJoin(w.stores, {
    token, email, firstName: "Pat", lastName: "Example", news: false,
  }, { now: NOW, env: ENV, mail: w.box.mail });

  assert.equal(asked.ok, true, "the join link goes");

  return tokenTo(w, email);
};

// POST /api/news/subscribe, the Farm News form, with `email`.
const newsFrom = async (w, email, when) => {
  w.time(when);

  const res = await news(new Request("https://x/api/news/subscribe", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({ email, firstName: "Pat" }),
  }), { stores: w.stores, env: ENV, now: when, mail: w.box.mail });

  return { status: res.status, body: await res.json().catch(() => null) };
};

test("27. While the address is closed, each way an account could come to " +
  "exist at it, or be renamed into it, is answered in today's words.",
async (t) => {
  quiet(t);

  await t.test("a sign-in link asked for it: today's answer, nothing sent",
    (s) => inEachWindow(s, () => null, async (w, where) => {
      assert.equal(await takesLinks(w, later(MINUTE)), false,
        `${where}: nothing sent`);
    }));

  await t.test("an earlier link to it, a buying group join included: " +
    "criterion 24's answer, by whether `auth` has run",
  (s) => inEachWindow(s, async (w) => {
    const link = await requestLink(w.stores, { email: OLD },
      { now: NOW, env: ENV, mail: w.box.mail });

    return {
      signIn: new URL(link.url).searchParams.get("token"),
      join: await joinLinkTo(w, OLD),
    };
  }, async (w, where, _answer, tokens) => {
    for (const [what, token] of Object.entries(tokens)) {
      await earlierLink(w, token, `${where}: ${what}`);
    }
  }));

  await t.test(`another customer's change into it: "${ASK_TAKEN}"`,
    (s) => inEachWindow(s, (w) => accountAt(w, OTHER),
      async (w, where, _answer, sam) => {
        const sent = linksTo(w, OLD);
        const asked = await askChange({ ...w, session: sam },
          { to: OLD, when: later(MINUTE) });

        assert.deepEqual([asked.status, asked.body],
          [422, { errors: { email: ASK_TAKEN } }], `${where}: Settings`);
        assert.equal(linksTo(w, OLD), sent, `${where}: no link to OLD`);
      }));

  await t.test("the farm's rename into it: today's words for an address " +
    "with an account, and its merge into it: today's for a ledger " +
    "mid-move", (s) => inEachWindow(s,
    (w) => accountAt(w, OTHER), async (w, where, _answer, sam) => {
      const check = await standing(w, OTHER, sam);
      const renamed = await asFarm(w, {
        from: OTHER, to: OLD, when: later(MINUTE),
      });

      assert.equal(renamed.error?.message, takenWords(OLD),
        `${where}: customers rename`);

      const merged = await wordsOf(mergeCustomer(w.stores, OTHER, OLD, {
        apply: true, by: "farmhand", env: ENV, now: later(MINUTE),
        square: offline, news: offline,
      }));

      assert.equal(merged, movingWords(OLD), `${where}: customers merge`);
      await check(where);
    }));

  await t.test("any other farm `customers` command naming it: " +
    `"${RENAME_BUSY}"`, (s) => inEachWindow(s, () => null,
    async (w, where) => {
      const before = stored(w);
      const commands = {
        show: () => showCustomer(w.stores, OLD),
        set: () => setCustomer(w.stores, OLD, { phone: "401-555-0199" }),
        delete: () => removeCustomer(w.stores, OLD, { by: "farmhand" }),
      };

      for (const [name, run] of Object.entries(commands)) {
        assert.equal(await wordsOf(run()), RENAME_BUSY,
          `${where}: customers ${name}`);
      }
      assert.equal(stored(w), before, `${where}: nothing changed`);
    }));

  await t.test("the farm's `customers forget` naming it: the rename " +
    "landed first, then the deletion", (s) => inEachWindow(s, () => null,
    async (w, where) => {
      const deletion = `job/deletion/${addressHash(NEW)}`;
      const said = await wordsOf(forgetCustomer(w.stores, OLD, {
        apply: true, by: "farmhand", env: ENV, now: later(MINUTE),
        mail: w.box.mail, square: fakeSquare,
      }));

      // The deletion's criterion 23: never refused, its `land` step
      // finishing the rename through the rename's own job.
      assert.notEqual(said, RENAME_BUSY, `${where}: not refused`);
      for (const minutes of [15, 40, 90]) {
        if (w.stores.jobs.data.get(deletion)?.end) break;
        await jobsAt(w, later(minutes * MINUTE));
      }
      assert.ok(recordOf(w.stores)?.end, `${where}: the rename ended`);
      // The account taken away: the deletion followed it to NEW and deleted
      // it there (the deletion's criterion 29).
      await followedTo(w, where, { from: OLD, to: NEW, by: "farm",
        amount: HELD.giftCard });
      assert.deepEqual(await balances(w.stores, NEW), NONE,
        `${where}: nothing at NEW`);
      assert.equal(await getCustomer(w.stores, OLD), null,
        `${where}: none at OLD`);
      assert.deepEqual(await balances(w.stores, OLD), NONE,
        `${where}: nothing at OLD`);
    }));

  await t.test("a Farm News signup with it: today's answer, nothing " +
    "written or sent", (s) => inEachWindow(s, () => null,
    async (w, where) => {
      const before = stored(w);
      const sent = mailTo(w, OLD).length;
      const answer = await newsFrom(w, OLD, later(MINUTE));

      assert.deepEqual([answer.status, answer.body], [200, { ok: true }],
        `${where}: today's answer`);
      assert.equal(stored(w), before, `${where}: nothing written`);
      assert.equal(mailTo(w, OLD).length, sent, `${where}: nothing sent`);
    }));
});

// Pat's rename with the old record's end landed and its answer lost,
// cut before the new record's tag is cleared.
const deleteLost = async (w) => {
  await asFarm(w, { stores: endLost(w) });
  assert.equal(await getCustomer(w.stores, OLD), null, "the end landed");
  assert.equal(recordOf(w.stores)?.end ?? null, null, "the job open");
};

// The rename's marks on the new record, which `drop-record` clears
// with the tag (docs/resumable-jobs.md, `record` and `drop-record`).
const MARKS = ["renamedFrom", "renamedBy", "renamedJob", "renamedEtag",
  "renamedBase"];

// A snapshot of `stored` with the marks left off the new record: what
// the recall may change and nothing more.
const unmarked = (shot) => JSON.stringify(JSON.parse(shot)
  .map(([name, entries]) => [name, entries.map(([key, value]) => [key,
    key === customerKey(NEW) ? Object.fromEntries(Object.entries(value)
      .filter(([field]) => !MARKS.includes(field))) : value])]));

// The two ways the rename is taken up after the lost answer.
const RECALLS = {
  "the jobs run": (w, when) => jobsAt(w, when),
  "the farm's `jobs resume`": (w, when) => jobsCli(w, "resume",
    ["rename", keyOf()], { when, envOf: ENV }),
};

test("28. A rename whose old record's delete landed with its answer lost " +
  "is ended `finished` by the next jobs run, or by the farm's `jobs " +
  "resume`, which first clears the job's own tag from the new record and " +
  "does nothing more, so no record made at the old address is ever " +
  "deleted by the job and no stale-mark alert is ever raised for it.",
async (t) => {
  quiet(t);

  for (const [name, recall] of Object.entries(RECALLS)) {
    await t.test(name, async (s) => {
      const w = await world(s);

      await deleteLost(w);
      assert.equal((await getCustomer(w.stores, NEW))?.renamedBy ?? null,
        recordOf(w.stores).createdAt, "the new record tagged by the job");

      const before = stored(w);

      await recall(w, later(15 * MINUTE));
      assert.deepEqual([recordOf(w.stores)?.end?.status,
        recordOf(w.stores)?.end?.reason], ["ended", "finished"]);

      const next = await getCustomer(w.stores, NEW);

      assert.deepEqual(MARKS.filter((field) => next?.[field] !== undefined),
        [], "the tag cleared, with the marks");
      assert.equal(stored(w), unmarked(before), "nothing more done");

      // A stranger takes the old address, then the jobs and the farm
      // try again, past the end mark's hour and a day on.
      const theirs = await accountAt(w, OLD, "Alex Newcomer");
      const hash = addressHash(OLD);
      const left = stored(w);

      await jobsAt(w, later(HOUR));
      await asFarm(w, { when: later(HOUR + MINUTE), resume: true });
      for (const hours of [2, 3, 26, 27]) {
        await jobsAt(w, later(hours * HOUR));
      }
      assert.equal(alertsOf(w, "job.rename.stale-mark").length, 0,
        "no stale-mark alert");
      assert.equal(stored(w), left, "the stranger's record, session and " +
        "help message untouched");
      assert.equal((await sessionAt(w.stores, theirs.id))?.email, OLD);
      assert.ok(w.stores.customers.data.get(`support/${hash}/m9`));
      assert.deepEqual([...w.stores.customers.data.keys()]
        .filter((k) => k.startsWith(`support/${addressHash(NEW)}/`)),
      [`support/${addressHash(NEW)}/m1`], "nothing of theirs at NEW");
      assert.deepEqual(await balances(w.stores, NEW), HELD,
        "NEW to the cent");
    });
  }
});

test("29. Once the job ends, the old address is an ordinary free address: " +
  "a sign-up there makes a new, empty account, and no link or session " +
  "from before or during the window opens either account as the wrong " +
  "person.", async (t) => {
  quiet(t);

  let ended = 0;

  await inEachWindow(t, async (w) => {
    const other = await createSession(w.stores, OLD, { now: NOW });
    const link = await requestLink(w.stores, { email: OLD },
      { now: NOW, env: ENV, mail: w.box.mail });

    return { other, token: new URL(link.url).searchParams.get("token") };
  }, async (w, where, _answer, { other, token }) => {
    await askLink(w, OLD, later(MINUTE));
    await jobsAt(w, later(15 * MINUTE));
    // A window the jobs do not end is criterion 28's.
    if (!recordOf(w.stores)?.end) return;
    ended += 1;

    // A sign-up at OLD now.
    const sent = linksTo(w, OLD);

    await askLink(w, OLD, later(16 * MINUTE));
    assert.equal(linksTo(w, OLD), sent + 1, `${where}: a link to OLD`);

    const signed = await follow(w, {
      token: tokenTo(w, OLD), when: later(16 * MINUTE),
    });
    const fresh = await sessionAt(w.stores, cookieId(signed),
      later(17 * MINUTE));

    assert.equal(fresh?.email, OLD, `${where}: signed up at OLD`);
    assert.equal(fresh.customer.avatar, null, `${where}: a new account`);
    assert.deepEqual(await balances(w.stores, OLD), NONE, `${where}: empty`);
    assert.deepEqual(await ordersFor(w.stores, OLD), [], `${where}: no orders`);

    // Pat's other session and earlier link open neither account.
    assert.equal(await sessionAt(w.stores, other.id, later(18 * MINUTE)),
      null, `${where}: the other session dead`);

    const late = await follow(w, { token, when: later(18 * MINUTE) });

    assert.notEqual(late.body?.ok, true, `${where}: the earlier link dead`);
    assert.notEqual((await sessionAt(w.stores, w.session.id,
      later(18 * MINUTE)))?.email, OLD,
    `${where}: Pat's own session never the new account at OLD`);
    assert.deepEqual(await balances(w.stores, NEW), HELD,
      `${where}: NEW to the cent`);
  });
  assert.ok(ended > 0, "some window ends");
});

test("25, amended. The `move-refused` guide says the old address stays " +
  "closed to sign-in until the job ends.", async (t) => {
  quiet(t);

  const w = await world(t);

  await saveCustomer(w.stores, { email: OTHER, name: "Sam" });
  await asFarm(w, { stores: takenOverAt(w.stores, pathOf(), "record",
    async () => {
      await w.stores.customers.set(creditKey(OLD), {
        ...await getLedger(w.stores, OLD), movingTo: OTHER,
        movingSince: NOW.toISOString(),
      });
    }) });

  const [alert] = alertsOf(w, "job.rename.move-refused");

  assert.ok(alert, "the alert");
  assert.match(textOf(alert), new RegExp("old address[\\s\\S]{0,80}closed" +
    "[\\s\\S]{0,80}sign-in[\\s\\S]{0,80}until the job ends", "i"));
});
