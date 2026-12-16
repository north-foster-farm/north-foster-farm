// The implementer's own tests of a card's send on the base
// (lib/giftcard-send.mjs), for what the criteria tests
// (test/job-cardsend.test.mjs) do not reach: the farm's words for each
// send that did not go, a code set twice, the count at payment for a
// card already held, the farm's send's log lines, a card left mid-send
// on a site with no secret, the scrub of a card sent with no job left
// to scrub it, and round 2's own parts: the farm's `--to`, a card void
// at the start, the order line's scrub, and the day rule of the
// invariants for an order of cards alone. And round 3's: the
// confirmation's reach, and a deleted recipient's line keeping the
// buyer's message.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { confirmation } from "../bin/confirm.mjs";
import { sendHeld } from "../netlify/functions/lib/giftcard-cart.mjs";
import { heldKey } from "../netlify/functions/lib/giftcard-held.mjs";
import {
  openKey, setCardCode, swapCard,
} from "../netlify/functions/lib/giftcard-records.mjs";
import {
  scrubLeftovers, withoutPeople,
} from "../netlify/functions/lib/giftcard-scrub.mjs";
import { SEND, deliverDue } from "../netlify/functions/lib/giftcard-send.mjs";
import {
  findByCode, getCard, issueCard, reissueCode,
} from "../netlify/functions/lib/giftcards.mjs";
import { runJob } from "../netlify/functions/lib/job-base.mjs";
import { checkInvariants } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { at, env, outbox } from "./giftcard-world.mjs";
import { logsOf, quiet } from "./giftcard-sales.mjs";
import { gate } from "./job-toy.mjs";

const DAY = "2026-10-08";
const WHEN = at(DAY, 9);
const ROBIN = { name: "Robin", email: "robin.extra@example.com" };
const BEA = { name: "Bea", email: "bea.extra@example.com" };
const NO_SECRET = Object.fromEntries(Object.entries(env)
  .filter(([name]) => !/SECRET$/.test(name)));

// A card to Robin, by email on DAY, with no order. -> its number
const card = async (stores, over = {}) => (await issueCard(stores, {
  amount: 2_000, buyer: BEA, recipient: ROBIN, deliverOn: DAY,
  origin: "site", now: at("2026-10-06"), ...over,
})).card.number;

const farmSend = (stores, number, box, over = {}) => sendHeld(stores, number,
  { env, mail: box.mail, now: WHEN, by: "farmhand", ...over });

describe("the farm's send", () => {
  it("words each send that did not go, and sends nothing", async (t) => {
    quiet(t);

    const stores = testStores();
    const box = outbox();
    const sent = await card(stores);
    const bare = await card(stores);
    const parked = await card(stores);

    await farmSend(stores, sent, box);
    await swapCard(stores, bare, (c) => ({ ...c, recipient: null,
      buyer: null }));
    await runJob(stores, SEND, { number: parked, via: "due" }, {
      clock: () => WHEN, now: () => WHEN, env: NO_SECRET, mail: box.mail,
      runner: "jobs", by: "jobs",
    });

    const before = box.sent.length;

    await assert.rejects(farmSend(stores, sent, box),
      /isn't waiting to be emailed\. Nothing was sent\./);
    await assert.rejects(farmSend(stores, bare, box),
      /has no address, so it was not sent\. Give it one with bin\/nff /);
    await assert.rejects(farmSend(stores, parked, box),
      /is waiting for you \(no-secret\), so it was not sent\./);
    await assert.rejects(farmSend(stores, "2026-999", box),
      /No gift card 2026-999\./);
    // The no-address park alerts the farm, and no card goes.
    assert.deepEqual(box.sent.slice(before).map((m) => m.subject),
      ["Site alert: job.giftcard-send.no-address"]);
  });

  it("steps back from a card another run is sending", async (t) => {
    quiet(t);

    const stores = testStores();
    const box = outbox();
    const number = await card(stores);
    const g = gate();
    const slow = async (m) => {
      await g.wait();

      return box.mail(m);
    };
    const first = farmSend(stores, number, { mail: slow });

    await g.arrived;
    await assert.rejects(farmSend(stores, number, box),
      /is being sent by another run\. Try again in a minute\./);
    g.free();
    await first;
    assert.equal(box.sent.length, 1);
  });

  it("logs the send with held before and after, the address masked",
    async (t) => {
      const logged = logsOf(t);
      const stores = testStores();
      const number = await card(stores);

      await swapCard(stores, number, (c) => ({ ...c, held: { at: "x" } }));
      await stores.orders.set(heldKey(number), { at: "x" });
      await farmSend(stores, number, outbox());

      const lines = logged.map((l) => JSON.parse(l));
      const send = lines.find((l) => l.event === "giftcard.send");
      const sentLine = lines.find((l) => l.event === "giftcard.sent");

      assert.deepEqual([send.by, send.card, send.before, send.after],
        ["farmhand", number, { held: true }, { held: false }]);
      assert.equal(sentLine.target, maskEmail(ROBIN.email));
      assert.ok(!logged.join("\n").includes(ROBIN.email));
      assert.equal(await stores.orders.get(heldKey(number)), null);
    });
});

describe("the code", () => {
  it("set twice to one code changes the card once", async (t) => {
    quiet(t);

    const stores = testStores();
    const number = await card(stores);
    const { code } = await reissueCode(stores, number, { now: WHEN });
    const once = await getCard(stores, number);
    const again = await setCardCode(stores, number, code, { now: WHEN });

    assert.deepEqual(again, once, "a card that holds the code is left");
    assert.equal((await findByCode(stores, code))?.number, number);
  });
});

describe("a card left mid-send", () => {
  it("parks no-secret on a site with no secret, not maybe-sent",
    async (t) => {
      quiet(t);

      const stores = testStores();
      const box = outbox();
      const number = await card(stores);

      await reissueCode(stores, number, { now: WHEN });
      await stores.orders.set(openKey(number), { number });
      assert.deepEqual(await deliverDue(stores, { env: NO_SECRET,
        mail: box.mail, now: WHEN }), []);
      assert.equal(stores.jobs.data.get(`job/giftcard-send/${number}`)
        ?.parked?.reason, "no-secret");
    });
});

describe("the scrub after a send", () => {
  it("scrubs a card sent with no job left to, as its deletion asked",
    async (t) => {
      quiet(t);

      const stores = testStores();
      const gone = await card(stores);
      const kept = await card(stores);
      const owed = await card(stores);
      const sent = { delivery: { sentAt: WHEN.toISOString(), n: 1 } };

      await swapCard(stores, gone, (c) => ({ ...c, ...sent,
        scrubOnSend: "x" }));
      await swapCard(stores, kept, (c) => ({ ...c, ...sent, message: "Hi",
        messageOnSend: "x" }));
      await swapCard(stores, owed, (c) => ({ ...c, message: "Hi",
        messageOnSend: "x" }));
      assert.deepEqual((await scrubLeftovers(stores, { now: WHEN })).sort(),
        [gone, kept].sort());

      const scrubbed = await getCard(stores, gone);
      const cleared = await getCard(stores, kept);

      assert.equal(scrubbed.recipient, null);
      assert.equal(cleared.message, "");
      assert.equal(cleared.messageOnSend, undefined);
      assert.deepEqual(cleared.recipient, ROBIN, "the recipient stays");
      assert.equal((await getCard(stores, owed)).message, "Hi",
        "a card still owed keeps its message");
      assert.deepEqual(await scrubLeftovers(stores, { now: WHEN }), []);
    });
});

describe("round 2's own parts", () => {
  it("--to gives a card with no address one, logged masked, and sends it",
    async (t) => {
      const logged = logsOf(t);
      const stores = testStores();
      const box = outbox();
      const number = await card(stores);

      await swapCard(stores, number, (c) => ({ ...c, recipient: null,
        buyer: null }));
      await assert.rejects(farmSend(stores, number, box, { to: "nobody" }),
        /isn't an email address\. Nothing was sent\./);
      await farmSend(stores, number, box, { to: ROBIN.email, resume: true });
      assert.deepEqual(box.sent.map((m) => m.to), [ROBIN.email]);

      const line = logged.map((l) => JSON.parse(l))
        .find((l) => l.event === "giftcard.readdressed");

      assert.deepEqual([line.by, line.before.target, line.after.target],
        ["farmhand", null, maskEmail(ROBIN.email)]);
      assert.ok(!logged.join("\n").includes(ROBIN.email));
    });

  it("refuses a card void at the start, saying so", async (t) => {
    quiet(t);

    const stores = testStores();
    const number = await card(stores);

    await swapCard(stores, number, (c) => ({ ...c, status: "void" }));
    await assert.rejects(farmSend(stores, number, outbox()),
      /is void, so it was not sent\./);
  });

  it("clears only the named lines of the cards given", () => {
    const line = (card, giftCard) => ({ card, giftCard: { amount: 1000,
      by: "email", ...giftCard } });
    const order = { id: "o", lines: [
      line("2026-001", { to: "Robin", email: "r@x.com", message: "Hi" }),
      line("2026-002", { to: "Kit", email: "k@x.com", message: "" }),
      { sku: "egg", qty: 1 },
    ] };
    const out = withoutPeople(order, new Set(["2026-001"]));

    assert.deepEqual(out.lines[0].giftCard,
      { amount: 1000, by: "email", to: "", email: "", message: "" });
    assert.equal(out.lines[1], order.lines[1]);
    assert.equal(out.lines[2], order.lines[2]);
    assert.equal(withoutPeople(out, new Set(["2026-001"])), out,
      "nothing left to clear: the same order");
  });

  it("holds an open order of cards alone to no day", () => {
    const order = { id: "o", status: "paid", fulfilment: { method: "email" },
      square: {}, paidAt: WHEN.toISOString() };

    assert.deepEqual(checkInvariants([order], WHEN), []);
  });
});

describe("round 3's own parts", () => {
  it("asks only for a send with --to", () => {
    const send = { group: "giftcards", action: "send", rest: ["2026-001"] };

    assert.equal(confirmation(send), null, "a plain send asks nothing");

    const asked = confirmation({ ...send, flags: { to: ROBIN.email } });

    assert.equal(asked.phrase, "2026-001");
    assert.ok(asked.does.includes(maskEmail(ROBIN.email)), asked.does);
  });

  it("keeps the buyer's message when only the recipient was deleted",
    () => {
      const order = { id: "o", lines: [{ card: "2026-001", giftCard: {
        amount: 1000, by: "email", to: "Robin", email: "r@x.com",
        message: "Hi" } }] };
      const out = withoutPeople(order, new Set(["2026-001"]),
        { keepMessage: true });

      assert.deepEqual(out.lines[0].giftCard, { amount: 1000, by: "email",
        to: "", email: "", message: "Hi" });
      assert.equal(withoutPeople(out, new Set(["2026-001"]),
        { keepMessage: true }), out);
    });
});
