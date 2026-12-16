// Criteria tests for the third round on pull request #1077 (Close the
// gift card follow-ups left after review): criteria R3-1 to R3-4 of
// the coordinator's list, one test each, named for it. The world is
// test/job-cardsend-kit.mjs, as test/job-cardsend-5.test.mjs has it.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. Readings, for the coordinator to rule on:
// - The refusal is what the farm's `bin/nff giftcards send` printed and
//   the error it ended with, as one text.
// - R3-1: "a command that would send the card" is any `giftcards send`
//   command. The day is the card's day as the command prints it
//   elsewhere (2026-10-08, the form of `giftcards issue`), or as a page
//   reads it (October 8), or, for a card due today, "today".
// - R3-1 and R3-2: when the refusal shows the card's own address, it
//   shows it masked, as every `giftcards` command prints an address
//   (lib/mask.mjs maskEmail): it never holds the address whole.
// - R3-2: "in the same breath" is the sentence that names the command.
// - R3-4: a second deletion is the same account deleted again, as a
//   rerun of the deletion is, and also after the buyer signs in again
//   with the same address and deletes that account.

import assert from "node:assert/strict";
import { test } from "node:test";

import { cardKey } from "../netlify/functions/lib/giftcard-records.mjs";
import { at, to } from "./giftcard-world.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  AT_EIGHT, DAY_OF, INBOX, LEE, NO_SECRET, account, farm, forget, isCard,
  jobsAt, recordOf, shop,
} from "./job-cardsend-kit.mjs";

// The address the farm gives with `--to`.
const NEW = "robin.elsewhere@example.org";

// The card's stored record, as its bytes.
const recordBytes = (w) => JSON.stringify(w.stores.orders.data
  .get(cardKey(w.number)) ?? null);

// The card's emails to its recipient.
const cardMailsOf = (w) => to(w.box.sent, INBOX).filter(isCard);

// Lee's card to Robin, due on its day, a later one.
const dueLater = () => shop();

// The same card on its day, before the jobs' first run on it.
const BEFORE_RUN = at(DAY_OF, 7);

// The same card, its send stopped by a run with no secret to make its
// code.
const parked = async () => {
  const w = await shop();

  await jobsAt(w, AT_EIGHT, { env: NO_SECRET });
  assert.ok(recordOf(w.stores, w.number)?.parked,
    "set up: the card's send is parked");
  assert.equal(cardMailsOf(w).length, 0, "set up: nothing went");

  return w;
};

const FLAGS = { "--to": { to: NEW }, "--to --resume": { to: NEW,
  resume: true } };

// Each card the farm gives `--to` that has an address, its send not
// stopped: how it is made, and when the farm runs the command.
const OWED = {
  "a card due on a later day": [dueLater, at("2026-10-06", 11)],
  "a card due today that no run has tried": [dueLater, BEFORE_RUN],
};

// The farm's `giftcards send <n>` with `flags`, run at `when` on card
// `w`. -> { text, failed, before, after, mailed }
const refusalOf = async (w, flags, when) => {
  const before = recordBytes(w);
  const sent = w.box.sent.length;
  const { text, failed } = await farm(w, "send", [w.number],
    { flags, when });

  return { text, failed, before, after: recordBytes(w),
    mailed: w.box.sent.length - sent };
};

// The refusal of `flags` on each card `cases` names. -> [{ name, w,
// refusal }]
const refusals = async (cases) => {
  const out = [];

  for (const [kind, [make, when]] of Object.entries(cases)) {
    for (const [said, flags] of Object.entries(FLAGS)) {
      const w = await make();

      out.push({ name: `${kind}, ${said}`, w,
        refusal: await refusalOf(w, flags, when) });
    }
  }

  return out;
};

// Refused, with nothing sent and the card's record as it was.
const assertNothingDone = ({ failed, text, before, after, mailed }) => {
  assert.equal(failed, true, `refused: ${text}`);
  assert.equal(mailed, 0, "nothing sent");
  assert.equal(after, before, "the card's record is unchanged");
  assert.ok(!text.toLowerCase().includes(INBOX),
    `the card's address, if shown, is masked: ${text}`);
};

// The card's day as the command or a page writes it.
const DAY = /2026-10-08|October 8\b/;

// --- R3-1 --------------------------------------------------------------

test("R3-1. `giftcards send <n> --to <new>`, with or without " +
  "`--resume`, on a card that already has an address and whose send " +
  "has not stopped names no command that would send the card. It says " +
  "the card already has an address and the day it is due to go, and " +
  "that `--to` is only for a card with none. Nothing is sent, and the " +
  "card's record is unchanged byte for byte.", async (t) => {
  quiet(t);

  for (const { name, w, refusal } of await refusals(OWED)) {
    await t.test(name, () => {
      const { text } = refusal;
      const today = name.includes("today");

      assertNothingDone(refusal);
      assert.doesNotMatch(text, /giftcards send/,
        `it names no send command: ${text}`);
      assert.match(text, /already has an address/i, text);
      assert.ok(DAY.test(text) || (today && /\btoday\b/i.test(text)),
        `it says the day the card is due: ${text}`);
      assert.match(text, /--to is only for a card with (?:none|no address)/i,
        text);
      assert.equal(to(w.box.sent, NEW).length, 0, "nothing to the new one");
    });
  }
});

// --- R3-2 --------------------------------------------------------------

// The sentence of `text` that holds `words`, or "".
const sentenceWith = (text, words) => String(text)
  .split(/(?<=[.!?])\s+|\n/).find((s) => s.includes(words)) || "";

test("R3-2. The same command on a card that already has an address and " +
  "whose send has stopped names `bin/nff giftcards send <n> --resume`, " +
  "and says in the same breath that it sends to the address the card " +
  "already has, not to the one given. The word \"there\" does not " +
  "appear. Nothing is sent by the refusal, and the record is unchanged.",
async (t) => {
  quiet(t);

  const PARKED = { "a parked card": [parked, at(DAY_OF, 10)] };

  for (const { name, w, refusal } of await refusals(PARKED)) {
    await t.test(name, () => {
      const { text } = refusal;
      const command = `bin/nff giftcards send ${w.number} --resume`;
      const sentence = sentenceWith(text, command);

      assertNothingDone(refusal);
      assert.ok(sentence, `it names "${command}": ${text}`);
      assert.match(sentence,
        /address (?:it|the card) already has|(?:its|the card's) own address/i,
        `the same sentence says where it sends: ${sentence}`);
      assert.match(sentence, /\bnot\b/i,
        `and that it is not the address given: ${sentence}`);
      assert.doesNotMatch(text, /\bthere\b/i, text);
    });
  }
});

// --- R3-3 --------------------------------------------------------------

test("R3-3. In neither refusal does the new address given with `--to` " +
  "appear unmasked beside words that could be read as where the card " +
  "will go: the refusal does not contain the `--to` address at all.",
async (t) => {
  quiet(t);

  const all = await refusals({ ...OWED,
    "a parked card": [parked, at(DAY_OF, 10)] });

  for (const { name, refusal } of all) {
    await t.test(name, () => {
      assert.equal(refusal.failed, true, `set up: refused: ${refusal.text}`);
      assert.ok(!refusal.text.toLowerCase().includes(NEW),
        `the --to address: ${refusal.text}`);
    });
  }
});

// --- R3-4 --------------------------------------------------------------

const LEE_ACCOUNT = { name: "Lee Example", email: LEE };

// Lee's card to Robin, sent, and Lee's account deleted once, which
// scrubs the card. -> the world and the card's record after
const scrubbedOnce = async () => {
  const w = await shop({ on: null });

  await account(w.stores, LEE_ACCOUNT);
  assert.equal(cardMailsOf(w).length, 1, "set up: the card went");
  assert.equal((await forget(w.stores, LEE, { when: at(DAY_OF, 9),
    mail: w.box.mail })).ok, true, "set up: the account deleted");

  const card = await w.stores.orders.get(cardKey(w.number));

  assert.ok(card && !card.buyer && card.scrubbedAt,
    `set up: the first deletion scrubbed the card: ${JSON.stringify(card)}`);

  return { w, first: recordBytes(w) };
};

// The second deletion, which may refuse: a refusal changes nothing.
const deleteAgain = (w, when) => forget(w.stores, LEE, {
  when, mail: w.box.mail,
}).catch(() => null);

test("R3-4. A second deletion of the same buyer's account changes " +
  "nothing on a card the first deletion already scrubbed: the card's " +
  "record after the second is byte for byte the record after the " +
  "first.", async (t) => {
  quiet(t);

  await t.test("deleted again", async () => {
    const { w, first } = await scrubbedOnce();

    await deleteAgain(w, at(DAY_OF, 12));
    assert.equal(recordBytes(w), first);
  });

  await t.test("signed in again and deleted again", async () => {
    const { w, first } = await scrubbedOnce();

    await account(w.stores, LEE_ACCOUNT, at(DAY_OF, 11));
    await deleteAgain(w, at(DAY_OF, 12));
    assert.equal(recordBytes(w), first);
  });
});
