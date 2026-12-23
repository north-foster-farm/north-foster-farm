// The implementer's own tests for gift cards, step 3 (#1029), beside
// the criteria tests in giftcards-cards.test.mjs: the parts those do
// not reach. A grant that moved with its account is never made twice,
// a card past the card's cap is never granted, an emailed card waits
// for its send day, a grant follows a ledger being moved, each new
// write logs one masked line, and the fix round's should-fix items: a
// claimed or spent card's balance check, the CLI's refusals as
// sentences, the report's Square order, and a deleted address's hour;
// then the several-cards email's form, a closed ledger left to its
// deletion for its hour, a move mark's week, and a deletion's wait
// for a hold not yet settled.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { sampleOrder } from "../bin/fixtures/request.mjs";
import { createSession, COOKIE } from "../netlify/functions/lib/auth.mjs";
import {
  CLOSED_MS, GIFT_CARD, LedgerClosing, MOVED_MS, closeLedger, creditBalance,
  creditKey, dropClosedMarks, grantCredit, grantGiftCard, markClosed,
  restoreCredit, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import {
  ORDER_PENDING, finishDeletions, forgetCustomer,
} from "../netlify/functions/lib/forget.mjs";
import { giftCardBalance } from "../netlify/functions/lib/giftcard-mail.mjs";
import {
  dropDeletion, reissueBalance,
} from "../netlify/functions/lib/giftcard-reissue.mjs";
import { giftCardOps } from "../netlify/functions/lib/giftcard-e2e.mjs";
import { giftCardEntries } from "../netlify/functions/lib/giftcard-library.mjs";
import { cardPdf, sheetPdf } from "../netlify/functions/lib/giftcard-pdf.mjs";
import {
  cardKey, codeKey, hashCode, openKey, swapCard,
} from "../netlify/functions/lib/giftcard-records.mjs";
import { deliverDue } from "../netlify/functions/lib/giftcard-send.mjs";
import {
  CLAIM_MS, claimSale, finishClaims, getCard, issueCard, printCards,
  redeemCard, scrubCards, spendCard,
} from "../netlify/functions/lib/giftcards.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { qrArt } from "../netlify/functions/lib/qr.mjs";
import * as square from "../netlify/functions/lib/square.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { handle } from "../netlify/functions/gift-cards.mjs";
import { giftcardsCommand } from "../bin/giftcards.mjs";
import { landedMove, ledgersLeft } from "./ledger-move.mjs";

const NOW = new Date("2026-12-12T15:00:00Z");
const PAT = "pat.extra@example.com";
// James's final message (2026-12-15), never edited.
const FINAL = "There was a problem deleting your account. The NFF " +
  "team has been notified, and your request will be handled as soon as " +
  "possible. You'll receive one final email from us confirming that your " +
  "account has been deleted. If you have questions in the meantime, get " +
  "in touch.";
const SAM = "sam.extra@example.com";
const ENV = { URL: "https://x", GIFT_CARD_CODE_SECRET: "test-only-secret" };
const RECIPIENT = { name: "Rae Recipient", email: "rae.extra@example.com" };

const lines = (t) => {
  const said = [];

  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, (...args) => {
      said.push(args.map(String).join(" "));
    });
  }

  return said;
};

const events = (said, event) => said.map((l) => {
  try {
    return JSON.parse(l);
  } catch {
    return {};
  }
}).filter((l) => l.event === event);

const mailbox = () => {
  const sent = [];

  return { sent, mail: async (m) => { sent.push(m); return { id: "m" }; } };
};

const sold = (stores, over = {}) => issueCard(stores, {
  amount: 5000, recipient: RECIPIENT, origin: "farm", now: NOW, ...over,
});

const gift = (stores, email) => creditBalance(stores, email, NOW, GIFT_CARD);

const post = (path, body, session) => handle(new Request(`https://x${path}`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json", "sec-fetch-site": "same-origin",
    ...(session ? { cookie: `${COOKIE}=${session.id}` } : {}),
  },
  body: JSON.stringify(body),
}), { stores: session.stores, env: ENV, now: NOW, ip: "203.0.113.40" });

describe("gift cards, step 3: the implementer's own (#1029)", () => {
  it("finishClaims grants nothing again for a grant that moved with its "
    + "account in a merge", async (t) => {
    lines(t);

    const stores = testStores();
    const { card, code } = await sold(stores);

    assert.equal((await redeemCard(stores, {
      code, email: PAT, now: NOW,
    })).status, "added");
    // The grant landed, then the card's mark was cut short.
    await swapCard(stores, card.number, (c) => ({
      ...c, claimed: { ...c.claimed, grantedAt: null },
    }));
    await stores.orders.set(openKey(card.number), { since: NOW.toISOString() });
    await landedMove(stores, PAT, SAM, { by: "test", now: NOW });

    assert.deepEqual(await finishClaims(stores, { now: NOW }),
      [card.number]);
    assert.equal(await gift(stores, SAM), 5000);
    assert.equal(await gift(stores, PAT), 0);
    assert.ok((await getCard(stores, card.number)).claimed.grantedAt);
    assert.equal(await stores.orders.get(openKey(card.number)), null);
  });

  it("grantGiftCard refuses more than one card's cap", async () => {
    await assert.rejects(grantGiftCard(testStores(), PAT, {
      amount: 50100, card: "2026-001", now: NOW,
    }), /at most \$500/);
  });

  it("a redeem while the ledger moves grants where it is going, and "
    + "one that cannot follow it answers 409 and leaves the claim for "
    + "the jobs", async (t) => {
    lines(t);

    const stores = testStores();
    const session = { ...await createSession(stores, PAT, { now: NOW }),
      stores };
    const moving = (from, to) => stores.customers.set(creditKey(from), {
      email: from, entries: [], movingTo: to, movingSince: NOW.toISOString(),
    });
    const first = await sold(stores);

    await moving(PAT, SAM);
    assert.equal((await post("/api/gift-cards/redeem", { code: first.code },
      session)).status, 200);
    assert.equal(await gift(stores, SAM), 5000, "granted at SAM");

    // Two moves that point at each other cannot be followed.
    const { card, code } = await sold(stores);

    await moving(SAM, PAT);

    const res = await post("/api/gift-cards/redeem", { code }, session);

    assert.equal(res.status, 409);
    assert.ok((await getCard(stores, card.number)).claimed);
    assert.ok(await stores.orders.get(openKey(card.number)));

    await stores.customers.set(creditKey(PAT), { email: PAT, entries: [] });
    await stores.customers.delete(creditKey(SAM));
    assert.deepEqual(await finishClaims(stores, { now: NOW }),
      [card.number]);
    assert.equal(await gift(stores, PAT), 5000);
  });

  it("a customer's own add logs one giftcard.add line, the account "
    + "masked", async (t) => {
    const said = lines(t);
    const stores = testStores();
    const { card, code } = await sold(stores);

    await redeemCard(stores, { code, email: PAT, now: NOW });

    const [line] = events(said, "giftcard.add");

    assert.equal(events(said, "giftcard.add").length, 1);
    assert.equal(line.card, card.number);
    assert.equal(line.account, maskEmail(PAT));
    assert.equal(JSON.stringify(line).includes(PAT), false);
  });

  it("a card with no address to send to is never marked sent",
    async (t) => {
      const said = lines(t);
      const stores = testStores();
      const box = mailbox();
      const made = await sold(stores, { deliverOn: "2026-12-20" });

      await swapCard(stores, made.card.number, (stored) => ({
        ...stored, recipient: null, buyer: null,
      }));
      assert.deepEqual(await deliverDue(stores, {
        env: ENV, mail: box.mail, now: new Date("2026-12-20T13:01:00Z"),
      }), []);
      assert.equal(box.sent.length, 0);
      assert.equal((await getCard(stores, made.card.number)).delivery, null);
      assert.ok(await stores.orders.get(openKey(made.card.number)),
        "still owed");
      assert.equal(events(said, "giftcard.send_failed").length, 1);
    });

  it("a deletion that must make cards refuses with no code secret, and "
    + "changes nothing", async (t) => {
    lines(t);

    const stores = testStores();

    await grantGiftCard(stores, PAT, {
      amount: 2000, card: "2026-902", now: NOW,
    });

    const before = JSON.stringify([...stores.customers.data,
      ...stores.orders.data]);
    const r = await forgetCustomer(stores, PAT, {
      apply: true, env: { URL: "https://x" }, now: NOW, mail: mailbox().mail,
      news: { removeContact: async () => "removed" },
    });

    assert.equal(r.ok, false);
    // Parked `no-secret`, answered with James's final message and no
    // "try again" (docs/resumable-jobs.md, Account deletion, criterion
    // 5, James, 2026-12-15).
    assert.equal(r.message, FINAL);
    assert.equal(JSON.stringify([...stores.customers.data,
      ...stores.orders.data]), before);
  });

  it("an emailed card waits for its send day, then goes once with a "
    + "fresh code", async (t) => {
    lines(t);

    const stores = testStores();
    const box = mailbox();
    const made = await sold(stores, { deliverOn: "2026-12-20" });
    const at = (iso) => new Date(iso);

    assert.deepEqual(await deliverDue(stores, {
      env: ENV, mail: box.mail, now: at("2026-12-20T12:59:00Z"),
    }), [], "before 8:00 AM in the farm's zone");
    assert.deepEqual(await deliverDue(stores, {
      env: ENV, mail: box.mail, now: at("2026-12-20T13:01:00Z"),
    }), [made.card.number]);
    assert.deepEqual(await deliverDue(stores, {
      env: ENV, mail: box.mail, now: at("2026-12-21T13:01:00Z"),
    }), [], "once");
    assert.equal(box.sent.length, 1);
    assert.equal(await stores.orders.get(codeKey(hashCode(made.code))),
      null, "the code made at the sale is replaced");
    assert.equal(box.sent[0].attachments[0].contentType, "application/pdf");
    assert.equal(await stores.orders.get(openKey(made.card.number)), null);
  });

  it("issue --no-send prints the code, and a later --on sends nothing "
    + "now", async (t) => {
    lines(t);

    const stores = testStores();
    const box = mailbox();
    const said = [];
    const run = (flags) => giftcardsCommand("issue", [], {
      stores, flags, out: (l) => said.push(l), env: ENV, mail: box.mail,
      now: NOW,
    });

    await run({ amount: "25", to: RECIPIENT.email, "no-send": true });
    assert.ok(said.some((l) => /[A-Z2-9]{4}-[A-Z2-9]{4}-/.test(l)));
    await run({ amount: "25", to: RECIPIENT.email, on: "2026-12-24" });
    assert.deepEqual(box.sent, []);
    assert.equal((await getCard(stores, "2026-002")).deliverOn,
      "2026-12-24");
  });

  it("print and scrub each log one line", async (t) => {
    const said = lines(t);
    const stores = testStores();

    await printCards(stores, { count: 2, now: NOW, by: "test" });
    await sold(stores, { now: new Date("2019-01-02T15:00:00Z") });
    await scrubCards(stores, { now: NOW });
    assert.equal(events(said, "giftcard.print").length, 1);
    assert.equal(events(said, "giftcard.scrub").length, 1);
  });

  it("the PDFs draw a card and a sheet, and the QR art has its quiet "
    + "zone", async (t) => {
    lines(t);

    const stores = testStores();
    const { card, code } = await sold(stores);
    const { cards, codes } = await printCards(stores, { count: 9, now: NOW });
    const art = qrArt("https://x/gift-cards/redeem/#ABCD");

    assert.equal(cardPdf(card, code, { site: "https://x" })
      .subarray(0, 4).toString("latin1"), "%PDF");
    assert.match(sheetPdf(cards, codes, { site: "https://x" })
      .toString("latin1"), /\/Count 2\b/);
    assert.equal(art.box[2], art.box[3]);
    assert.match(art.ops, / re f$/);
  });

  it("the e2e ops issue a card and remove it with its code", async (t) => {
    lines(t);

    const stores = testStores();
    const { number, code } = await giftCardOps.giftCardIssue(stores, {
      amount: 2500,
    });

    assert.match(code, /^[A-Z2-9]{4}(?:-[A-Z2-9]{4}){3}$/);
    assert.deepEqual(await giftCardOps.giftCardDelete(stores, { number }),
      { removed: true });
    assert.equal(await stores.orders.get(cardKey(number)), null);
    assert.equal(await stores.orders.get(codeKey(hashCode(code))), null);
    await assert.rejects(giftCardOps.giftCardDelete(stores, {}));
  });

  it("each library email builds, and none names an expiry", () => {
    for (const entry of giftCardEntries) {
      const built = entry.build({ site: "https://x", order: "https://x/o" });

      assert.ok(built.subject && built.text && built.html, entry.id);
      assert.equal(/expires? on|expiration date of/i.test(built.text),
        false, entry.id);
    }
  });

  it("a buyer's name and message stay text in the card's email",
    async (t) => {
      lines(t);

      const stores = testStores();
      const hostile = "<zz-x onload=1>\"zzattr";
      const box = mailbox();

      await giftcardsCommand("issue", [], {
        stores, out: () => {}, env: ENV, mail: box.mail, now: NOW,
        flags: {
          amount: "25", to: RECIPIENT.email, "to-name": hostile,
          buyer: "bea.extra@example.com", "buyer-name": hostile,
          message: hostile,
        },
      });

      const [{ html }] = box.sent;

      assert.equal(html.includes("<zz-"), false);
      assert.equal(html.includes("\"zzattr"), false);
    });

  it("a claimed or a spent card's balance check answers its number and "
    + "nothing left, and is not counted as a miss", async (t) => {
    lines(t);

    const stores = testStores();
    const added = await sold(stores);
    const spent = await sold(stores);
    const check = async (code) => {
      const res = await post("/api/gift-cards/balance", { code }, { stores });

      return { status: res.status, body: await res.json() };
    };

    await redeemCard(stores, { code: added.code, email: PAT, now: NOW });
    await spendCard(stores, spent.card.number, { amount: 5000, now: NOW });
    for (let i = 0; i < 10; i++) {
      assert.deepEqual(await check(added.code), {
        status: 200, body: { number: added.card.number, balance: 0 },
      });
    }
    assert.deepEqual(await check(spent.code), {
      status: 200, body: { number: spent.card.number, balance: 0 },
    });
    assert.equal((await check("ZZZZ-YYYY-XXXX-WWWW")).status, 422,
      "a miss after them is the first counted");
  });

  it("the CLI's refusals say what happened and what to do", async (t) => {
    lines(t);

    const stores = testStores();
    const dir = mkdtempSync(join(tmpdir(), "giftcards-extra-"));
    const kept = join(dir, "kept.pdf");
    const run = (args, flags) => giftcardsCommand(args[0], args.slice(1), {
      stores, flags, out: () => null, env: ENV, now: NOW,
    });

    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(kept, "keep");
    await grantGiftCard(stores, PAT, {
      amount: 50000, card: "2026-900", now: NOW,
    });

    const { card } = await sold(stores);

    await assert.rejects(run(["claim", card.number], { to: PAT }), (e) =>
      /past \$500\. Nothing changed\. Add it once some of the balance is /
        .test(e.message) && !/over_cap/.test(e.message));
    await assert.rejects(run(["claim", card.number], { to: SAM }).then(() =>
      run(["claim", card.number], { to: SAM })), /is on that account already/);
    await assert.rejects(run(["print"], { count: "1", out: kept }),
      /is there already\. Give --out a new file\. Nothing printed\./);
    await assert.rejects(run(["issue"], { amount: "50", paid: "card" }),
      /needs that sale's --square-order <id>\. Nothing changed\./);
  });

  it("report names how each card was paid and the Square order its sale "
    + "was attached to", async (t) => {
    lines(t);

    const stores = testStores();
    const said = [];

    await issueCard(stores, {
      amount: 6000, origin: "farm", now: NOW,
      payment: { via: "square", method: "card" },
      square: {
        orderId: "SQ-ORDER-1", paymentId: "SQ-PAY-1", customerId: null,
      },
    });
    await giftcardsCommand("report", [], {
      stores, out: (l) => said.push(l), env: ENV, now: NOW,
    });
    assert.ok(said.some((l) => l.includes("paid card")
      && l.includes("square order SQ-ORDER-1")), said.join("\n"));
  });

  it("a deleted account's address takes no grant for an hour, then the "
    + "jobs let it open a new one", async (t) => {
    lines(t);

    const stores = testStores();
    const later = (ms) => new Date(NOW.getTime() + ms);
    const grant = () => grantGiftCard(stores, PAT, {
      amount: 1000, card: "2026-901", now: NOW,
    });

    await markClosed(stores, PAT, NOW);
    await assert.rejects(grant(), LedgerClosing);
    assert.equal(await dropClosedMarks(stores, { now: later(CLOSED_MS / 2) }),
      0);
    assert.equal(await dropClosedMarks(stores, { now: later(CLOSED_MS) }), 1);
    await grant();
    assert.equal(await gift(stores, PAT), 1000);
  });

  it("the several-cards email has one button, each code as text, and "
    + "amounts with a thousands comma", () => {
    const made = [[50000, "AAAABBBBCCCCDDDD"], [23456, "EEEEFFFFGGGGHHHH"]]
      .map(([amount, code], i) => ({
        card: { number: `2026-01${i}`, amount, spent: [], claimed: null,
          voided: null, status: "active" },
        code,
      }));
    const { text, html } = giftCardBalance(made, {
      links: { site: "https://x" }, credit: 120000,
    });

    assert.match(text, /balance of \$734\.56 is now on 2 new gift cards/);
    // (2026-12-15: the rest is credit too, with no second name,
    // criterion 1 of test/one-credit.test.mjs.)
    assert.match(text, /\$1,200\b/);
    assert.doesNotMatch(text, /store credit|your balance|balances/i);
    assert.match(text, /at most \$500\./);
    assert.equal((html.match(/redeem\//g) || []).length, 1, "one button");
    assert.equal(html.includes("#AAAA"), false, "no code in a link");
    for (const code of ["AAAA-BBBB-CCCC-DDDD", "EEEE-FFFF-GGGG-HHHH"]) {
      assert.ok(text.includes(code), code);
    }
  });

  it("the jobs leave a closed ledger to its deletion for an hour, then "
    + "finish it", async (t) => {
    lines(t);

    const stores = testStores();
    const { sent, mail } = mailbox();

    await grantGiftCard(stores, PAT, {
      amount: 2000, card: "2026-902", now: NOW,
    });
    await closeLedger(stores, PAT, { now: NOW });
    assert.deepEqual(await finishDeletions(stores, {
      env: ENV, mail, now: new Date(NOW.getTime() + CLOSED_MS - 1),
    }), []);
    assert.equal(sent.length, 0);
    assert.deepEqual(await finishDeletions(stores, {
      env: ENV, mail, now: new Date(NOW.getTime() + CLOSED_MS),
    }), [maskEmail(PAT)]);
    assert.equal(sent.length, 1);
    assert.deepEqual(await ledgersLeft(stores), []);
  });

  it("an empty ledger's move mark is kept a week", async (t) => {
    lines(t);

    const stores = testStores();
    const later = (ms) => new Date(NOW.getTime() + ms);

    await landedMove(stores, PAT, SAM, { by: "test", now: NOW });
    assert.equal((await stores.customers.list("credit-moved/")).length, 1);
    assert.equal(await dropClosedMarks(stores, { now: later(MOVED_MS - 1) }),
      0);
    assert.equal(await dropClosedMarks(stores, { now: later(MOVED_MS) }), 1);
    assert.deepEqual(await stores.customers.list("credit-moved/"), []);
  });

  it("a deletion waits while an order not yet recorded holds some of the "
    + "balance, and goes ahead once it is given back", async (t) => {
    lines(t);

    const stores = testStores();
    const hold = { orderId: "NFF-2612-HOLD", now: NOW, kind: GIFT_CARD };
    const forget = () => forgetCustomer(stores, PAT, {
      apply: true, env: ENV, now: NOW, mail: mailbox().mail, by: "test",
      news: { removeContact: async () => "removed" },
    });

    await grantGiftCard(stores, PAT, {
      amount: 5000, card: "2026-903", now: NOW,
    });
    await spendCredit(stores, PAT, { ...hold, amount: 2000 });
    assert.deepEqual(await forget(), {
      ok: false, wait: "order", message: ORDER_PENDING,
    });
    assert.equal(await gift(stores, PAT), 3000, "the ledger open again");
    await restoreCredit(stores, PAT, { ...hold, amount: 2000 });
    assert.equal((await forget()).ok, true);
    assert.deepEqual(await ledgersLeft(stores), []);
  });
});

// One Square sale backs one card (#1044): two commands at the same
// moment against it, each for a different recipient.
describe("gift cards, step 3: a Square sale's claim (#1044)", () => {
  const FAKE = { ...ENV, SITE_CONTEXT: "dev", SQUARE_ENV: "fake" };
  const rung = async () => {
    const order = sampleOrder({ kind: "pickup", email: PAT });
    const made = await square.createOrder(order, "claim-sale", { env: FAKE });
    const total = (await square.getOrder(made.squareOrderId, { env: FAKE }))
      .total_money.amount;

    await square.createPayment({
      order, squareOrderId: made.squareOrderId, customerId: made.customerId,
      key: "claim-sale", source: { cash: true }, amount: total,
    }, { env: FAKE });

    return { id: made.squareOrderId, dollars: String(total / 100) };
  };

  it("two commands at once on one sale make one card and one "
    + "refusal", async (t) => {
    lines(t);
    fakeSquare.forgetFake();

    const stores = testStores();
    const sale = await rung();
    const run = (to) => giftcardsCommand("issue", [], {
      stores, out: () => {}, env: FAKE, mail: mailbox().mail, now: NOW,
      flags: {
        amount: sale.dollars, paid: "card", "square-order": sale.id, to,
      },
    });
    const results = await Promise.allSettled([
      run(RECIPIENT.email), run(SAM),
    ]);
    const cards = (await stores.orders.list("giftcard/"))
      .filter(({ key }) => /^giftcard\/\d{4}-\d{3,}$/.test(key));

    assert.deepEqual(results.map((r) => r.status).sort(),
      ["fulfilled", "rejected"]);
    assert.match(results.find((r) => r.status === "rejected").reason.message,
      /sale already/);
    assert.equal(cards.length, 1);
  });

  it("a claim taken over while its command stalled writes no card",
    async (t) => {
      lines(t);
      fakeSquare.forgetFake();

      const stores = testStores();
      const sale = await rung();
      const claimKey = `giftcard-sale/${sale.id}`;
      const { create, get } = stores.orders;
      let claimed = false;

      // Once this command has claimed the sale, another takes it over
      // after the hour, before this one writes its card.
      stores.orders.create = async (key, value) => {
        const made = await create.call(stores.orders, key, value);

        if (key === claimKey && made) claimed = true;

        return made;
      };
      stores.orders.get = async (key) => {
        if (key === claimKey && claimed) {
          claimed = false;
          await stores.orders.set(claimKey, {
            key: "other", number: "2026-099",
            at: new Date(NOW.getTime() + CLAIM_MS).toISOString(),
          });
        }

        return get.call(stores.orders, key);
      };
      await assert.rejects(giftcardsCommand("issue", [], {
        stores, out: () => {}, env: FAKE, mail: mailbox().mail, now: NOW,
        flags: {
          amount: sale.dollars, paid: "card", "square-order": sale.id,
          to: RECIPIENT.email,
        },
      }), /2026-099's sale already/);
      assert.deepEqual(await stores.orders.list("giftcard/"), []);
    });

  it("of two claims at once, one holds the sale", async () => {
    const stores = testStores();
    const claims = await Promise.all(["a", "b"].map((key, i) =>
      claimSale(stores, "SQ-1", { key, number: `2026-00${i + 1}`, now: NOW })));

    assert.equal(claims.filter((held) => held === null).length, 1);
    assert.equal(await claimSale(stores, "SQ-1", {
      key: claims[0] === null ? "a" : "b", number: "2026-009", now: NOW,
    }), null, "a rerun of the holder finds the sale its own");
  });

  it("a claim no card took lets go after an hour", async () => {
    const stores = testStores();

    await claimSale(stores, "SQ-2", { key: "a", number: "2026-001", now: NOW });
    assert.equal(await claimSale(stores, "SQ-2", {
      key: "b", number: "2026-002", now: NOW,
    }), "2026-001");
    assert.equal(await claimSale(stores, "SQ-2", {
      key: "b", number: "2026-002",
      now: new Date(NOW.getTime() + CLAIM_MS),
    }), null);
  });
});

describe("gift cards, step 3: a stopped deletion dropped (#1029)", () => {
  it("the ledger keeps its store credit and loses its seed, and the "
    + "cards keep the gift card money", async (t) => {
    lines(t);

    const stores = testStores();
    const { sent, mail } = mailbox();

    await grantGiftCard(stores, PAT, {
      amount: 2000, card: "2026-902", now: NOW,
    });
    await grantCredit(stores, PAT, {
      amount: 500, now: NOW, from: { kind: "farm" },
    });
    await reissueBalance(stores, PAT, {
      env: ENV, now: NOW, mail: async () => {
        throw new Error("mail down");
      },
    }).catch(() => null);

    const closedLedger = await stores.customers.get(creditKey(PAT));

    assert.match(closedLedger.codeSeed, /^[0-9a-f]{64}$/);
    assert.equal(await dropDeletion(stores, PAT, { env: ENV, mail, now: NOW }),
      true);
    assert.equal(sent.length, 1);

    const ledger = await stores.customers.get(creditKey(PAT));
    const [number] = closedLedger.reissued;

    assert.equal(ledger.closing, undefined);
    assert.equal(ledger.codeSeed, undefined);
    assert.equal(await gift(stores, PAT), 0);
    assert.equal(await creditBalance(stores, PAT, NOW), 500);
    assert.equal((await getCard(stores, number)).status, "active");
    assert.equal(await dropDeletion(stores, PAT, { env: ENV, mail, now: NOW }),
      false, "once");
    assert.equal(sent.length, 1);
  });

  it("a failed email leaves the ledger closed for the next run",
    async (t) => {
      lines(t);

      const stores = testStores();
      const down = async () => {
        throw new Error("mail down");
      };

      await grantGiftCard(stores, PAT, {
        amount: 2000, card: "2026-902", now: NOW,
      });
      await reissueBalance(stores, PAT, { env: ENV, now: NOW, mail: down })
        .catch(() => null);
      await assert.rejects(dropDeletion(stores, PAT, {
        env: ENV, mail: down, now: NOW,
      }));
      assert.ok((await stores.customers.get(creditKey(PAT))).closing);
    });
});
