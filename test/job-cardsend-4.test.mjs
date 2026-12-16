// Criteria tests for what was left on #1066 (Gift cards in the cart:
// follow-ups from the last reviews) from the reviews of the card send
// on the job base: criteria 7 to 9 of the coordinator's list, one test
// each, named for it. Criteria 1 to 6 are test/giftcards-cart-6.test.mjs.
// The world is test/job-cardsend-kit.mjs, as rounds 2 and 3 have it.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. Readings, for the coordinator to rule on:
// - Criterion 7: the command the farm is told to run is the first
//   `bin/nff giftcards ...` in what the command printed, its flags read
//   as a shell would pass them.
// - Criterion 9: a card that is not owed is one already sent, with its
//   address kept or gone.

import assert from "node:assert/strict";
import { test } from "node:test";

import { fulfillOrder } from "../netlify/functions/lib/admin.mjs";
import { swapCard } from "../netlify/functions/lib/giftcard-records.mjs";
import { getOrder } from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import {
  PICKUP, TODAY, at, body, cardLines, emailed, item, outbox, paid, to,
} from "./giftcard-world.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  AT_EIGHT, DAY_OF, LEE, MESSAGE, account, cliEnv, farm, forget, isCard,
  jobsAt, recordOf, refund, shop,
} from "./job-cardsend-kit.mjs";

// The address the farm gives.
const NEW = "robin.elsewhere@example.org";

// Lee's card with its address gone, parked `no-address` by the jobs on
// its day: the card the farm gives an address to.
const noAddress = async () => {
  const w = await shop();

  await swapCard(w.stores, w.number, (stored) => ({
    ...stored, recipient: null, buyer: null,
  }));
  await jobsAt(w, AT_EIGHT);

  return w;
};

// The first farm command in `text`, as a shell would pass it: its
// action, the words after it and its flags. -> null when there is none
const commandIn = (text) => {
  const found = String(text).match(/bin\/nff giftcards (.+)$/m);

  if (!found) return null;

  const words = found[1].trim().replace(/[.,]$/, "").split(/\s+/);
  const [action, ...tail] = words;
  const rest = [];
  const flags = {};

  for (let i = 0; i < tail.length; i += 1) {
    const word = tail[i];

    if (!word.startsWith("--")) rest.push(word);
    else if (tail[i + 1] && !tail[i + 1].startsWith("--")
      && word !== "--resume") {
      flags[word.slice(2)] = tail[i + 1].replace(/[.,]$/, "");
      i += 1;
    } else flags[word.slice(2)] = true;
  }

  return { action, rest, flags, said: found[0] };
};

const cardsTo = (box, email) => to(box.sent, email).filter(isCard);

test("7. `bin/nff giftcards send <n> --to <email>` without `--resume`, " +
  "on a card parked for want of an address, never leaves the farm with " +
  "an instruction that cannot work: the command it prints, run exactly " +
  "as printed, sends the card once.", async (t) => {
  quiet(t);

  const w = await noAddress();

  assert.equal(recordOf(w.stores, w.number)?.parked?.reason, "no-address",
    "set up: parked for an address");

  const first = await farm(w, "send", [w.number], { flags: { to: NEW } });

  assert.equal(cardsTo(w.box, NEW).length, 0,
    `without --resume, nothing is sent: ${first.text}`);

  const told = commandIn(first.text);

  assert.ok(told, `it names a command to run: ${first.text}`);
  assert.ok(!/[<>]/.test(told.said), `a command that runs as printed: ${
    told.said}`);

  const second = await farm(w, told.action, told.rest,
    { flags: told.flags, when: at(DAY_OF, 11) });

  assert.equal(second.failed, false,
    `"${told.said}", run as printed: ${second.text}`);
  assert.equal(cardsTo(w.box, NEW).length, 1, "the card is sent, once");
});

// Lee's card to Lee, with a message, on a later day, bought with a
// chicken picked up the next day so the order is fulfilled and the
// account can be deleted before the card's day.
const toHimself = async () => {
  const stores = testStores();
  const box = outbox();

  await account(stores, { name: "Lee Example", email: LEE });

  const order = await paid(stores, body([item(), emailed(10, {
    to: "Lee Example", email: LEE, on: DAY_OF, message: MESSAGE,
  })], 4_000, {
    fulfilment: PICKUP,
    customer: { email: LEE, firstName: "Lee", lastName: "Example" },
  }), { mail: box.mail });

  await fulfillOrder(stores, order.id, { now: at(PICKUP.date, 11),
    env: cliEnv, mail: box.mail, square: recordedSquare });

  return { stores, box, order, number: cardLines(order)[0].card };
};

// Whether `value` holds any of these, case aside. -> those it holds
const holdsAny = (value, words) => {
  const text = JSON.stringify(value ?? null).toLowerCase();

  return words.filter((word) => text.includes(word.toLowerCase()));
};

test("8. A buyer who named themselves as the recipient and is deleted " +
  "while their card is still owed: once the card has gone, their " +
  "order's gift card line holds no message, name or address.",
async (t) => {
  quiet(t);

  const w = await toHimself();

  assert.equal((await forget(w.stores, LEE, { when: at(PICKUP.date, 12),
    mail: w.box.mail })).ok, true, "the account deleted");
  await jobsAt(w, AT_EIGHT);
  assert.equal(cardsTo(w.box, LEE).length, 1, "the card still went");
  await jobsAt(w, at(DAY_OF, 9));

  const [line] = cardLines(await getOrder(w.stores, w.order.id));

  assert.deepEqual(holdsAny(line.giftCard, [MESSAGE, "Lee Example", LEE]),
    [], "the line holds none of them once the card has gone");
});

// The sentence of `text` that names card `number`, or "".
const sentenceOf = (text, number) => String(text)
  .split(/(?<=[.!?])\s+|\n/).find((s) => s.includes(number)) || "";

// Words that say a card is owed nothing.
const NOT_OWED = new RegExp([
  String.raw`\b(?:isn't|is not|not|no longer) (?:owed|waiting to be ` +
    String.raw`emailed|waiting for (?:its )?email)\b`,
  String.raw`\balready (?:been )?(?:sent|emailed)\b`,
  String.raw`\b(?:was|has been) (?:already )?sent\b`,
].join("|"), "i");

// The cards `--to` refuses, the words its sentence must hold.
const REFUSED = {
  "a void card": [async () => {
    const w = await shop();

    await refund(w, at(TODAY, 11));

    return w;
  }, /\bvoid\b/i],
  "a void card with no address": [async () => {
    const w = await noAddress();

    await refund(w, at(DAY_OF, 9));

    return w;
  }, /\bvoid\b/i],
  "a sent card": [() => shop({ on: null }), NOT_OWED],
  "a sent card whose address is gone": [async () => {
    const w = await shop({ on: null });

    await swapCard(w.stores, w.number, (stored) => ({
      ...stored, recipient: null, buyer: null,
    }));

    return w;
  }, NOT_OWED],
};

test("9. `--to` on a void card says the card is void, and on a card " +
  "that is not owed says so, each in its own sentence naming the card.",
async (t) => {
  quiet(t);

  for (const [kind, [make, says]] of Object.entries(REFUSED)) {
    await t.test(kind, async () => {
      const w = await make();
      const sent = w.box.sent.length;
      const { text, failed } = await farm(w, "send", [w.number],
        { flags: { to: NEW }, when: at(DAY_OF, 10) });
      const sentence = sentenceOf(text, w.number);

      assert.equal(failed, true, `refused: ${text}`);
      assert.equal(w.box.sent.length, sent, "nothing emailed");
      assert.match(sentence, says, `the sentence naming the card: ${text}`);
    });
  }
});
