// Criteria tests for the second round of reviews on pull request #1077
// (Close the gift card follow-ups left after review): criteria R2-4,
// R2-5 and R2-6 of the coordinator's list, one test each, named for
// it. R2-1 to R2-3, R2-7 and R2-8 are test/giftcards-cart-7.test.mjs.
// The world is test/job-cardsend-kit.mjs, as rounds 2 to 4 have it.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. Readings, for the coordinator to rule on:
// - R2-5: the card has its address and is parked for another reason
//   (no secret to make its code), so `--resume` is what it needs. "The
//   command that will work" is held to that: run as named, it sends
//   the card once, to the address it already had.
// - R2-6: the buyer's message stays on the buyer's order line after the
//   recipient's deletion, and after the card goes out to them, since
//   the buyer was not deleted.

import assert from "node:assert/strict";
import { test } from "node:test";

import { fulfillOrder } from "../netlify/functions/lib/admin.mjs";
import { getCard } from "../netlify/functions/lib/giftcard-records.mjs";
import { getOrder } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import {
  PICKUP, at, body, cardLines, emailed, item, outbox, paid, to,
} from "./giftcard-world.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  AT_EIGHT, DAY_OF, INBOX, LEE, MESSAGE, NO_SECRET, account, cliEnv, farm,
  forget, isCard, jobsAt, recordOf, shop,
} from "./job-cardsend-kit.mjs";

const NEW = "robin.elsewhere@example.org";
const cardsTo = (box, email) => to(box.sent, email).filter(isCard);

// The words of `value`, as JSON, that hold any of `words`, case aside.
const heldOf = (value, words) => words.filter((word) =>
  JSON.stringify(value ?? null).toLowerCase().includes(word.toLowerCase()));

// --- R2-4 --------------------------------------------------------------

// Lee's anonymous card to Lee's own address, with a message, on a later
// day, in an order with a chicken picked up first, so the order is done
// and the account may go before the card's day.
const anonymousToHimself = async () => {
  const stores = testStores();
  const box = outbox();
  const lee = { email: LEE, firstName: "Lee", lastName: "Example" };

  await account(stores, { name: "Lee Example", email: LEE });

  const card = emailed(10, { to: "Lee Example", email: LEE, on: DAY_OF,
    message: MESSAGE, anonymous: true });
  const order = await paid(stores, body([item(), card], 4_000,
    { fulfilment: PICKUP, customer: lee }), { mail: box.mail });
  const [line] = cardLines(order);

  assert.equal(line.giftCard.anonymous, true, "set up: sent anonymously");
  await fulfillOrder(stores, order.id, { now: at(PICKUP.date, 11),
    env: cliEnv, mail: box.mail, square: recordedSquare });

  return { stores, box, order, number: line.card };
};

test("R2-4. A buyer who sent an anonymous card to themselves and then " +
  "deleted their account: once the card has gone, the order's gift " +
  "line holds no message, no name and no address.", async (t) => {
  quiet(t);

  const w = await anonymousToHimself();
  const deleted = await forget(w.stores, LEE, {
    when: at(PICKUP.date, 12), mail: w.box.mail,
  });

  assert.equal(deleted.ok, true, "set up: the account deleted");
  await jobsAt(w, AT_EIGHT);
  assert.equal(cardsTo(w.box, LEE).length, 1, "set up: the card went");
  await jobsAt(w, at(DAY_OF, 9));

  const [line] = cardLines(await getOrder(w.stores, w.order.id));

  assert.deepEqual(heldOf(line.giftCard, [MESSAGE, "Lee Example", LEE]),
    [], `the gift line once the card has gone: ${
      JSON.stringify(line.giftCard)}`);
});

// --- R2-5 --------------------------------------------------------------

test("R2-5. `giftcards send <n> --to <email> --resume` on a card that " +
  "already has an address is refused, and the refusal names the " +
  "command that will work: `bin/nff giftcards send <n> --resume`.",
async (t) => {
  quiet(t);

  const w = await shop();

  await jobsAt(w, AT_EIGHT, { env: NO_SECRET });
  assert.ok(recordOf(w.stores, w.number)?.parked,
    "set up: the card's send is parked");

  const sent = w.box.sent.length;
  const { text, failed } = await farm(w, "send", [w.number],
    { flags: { to: NEW, resume: true } });
  const card = await getCard(w.stores, w.number);
  const named = `bin/nff giftcards send ${w.number} --resume`;

  assert.equal(failed, true, `refused: ${text}`);
  assert.equal(w.box.sent.length, sent, "nothing emailed");
  assert.equal(card.recipient.email, INBOX, "the card keeps its address");
  assert.ok(text.includes(named), `the refusal names "${named}": ${text}`);

  const run = await farm(w, "send", [w.number],
    { flags: { resume: true }, when: at(DAY_OF, 11) });

  assert.equal(run.failed, false, `"${named}", run: ${run.text}`);
  assert.equal(cardsTo(w.box, INBOX).length, 1, "the card is sent, once");
  assert.equal(cardsTo(w.box, NEW).length, 0, "and never to the other");
});

// --- R2-6 --------------------------------------------------------------

const ROBIN = { name: "Robin Example", email: INBOX };

// The message on the buyer's order line now.
const messageOn = async (w) =>
  cardLines(await getOrder(w.stores, w.order.id))[0].giftCard.message;

test("R2-6. A recipient who deletes their account does not wipe the " +
  "message from the buyer's own order: after the recipient's deletion, " +
  "the buyer's order line still holds the message the buyer wrote.",
async (t) => {
  quiet(t);

  await t.test("deleted while the card is still owed", async () => {
    const w = await shop({ message: MESSAGE });

    await account(w.stores, ROBIN);
    assert.equal((await forget(w.stores, INBOX, { mail: w.box.mail })).ok,
      true, "set up: the recipient's account deleted");
    assert.equal(await messageOn(w), MESSAGE, "after the deletion");
    await jobsAt(w, AT_EIGHT);
    assert.equal(cardsTo(w.box, INBOX).length, 1, "set up: the card went");
    await jobsAt(w, at(DAY_OF, 9));
    assert.equal(await messageOn(w), MESSAGE, "after the card went");
  });

  await t.test("deleted after the card went", async () => {
    const w = await shop({ on: null, message: MESSAGE });

    assert.equal(cardsTo(w.box, INBOX).length, 1, "set up: the card went");
    await account(w.stores, ROBIN);
    assert.equal((await forget(w.stores, INBOX, {
      when: at(DAY_OF, 9), mail: w.box.mail,
    })).ok, true, "set up: the recipient's account deleted");
    assert.equal(await messageOn(w), MESSAGE, "after the deletion");
  });
});
