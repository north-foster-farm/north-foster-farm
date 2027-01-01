// What the farm sees today of `customers merge` that phase 4's
// criterion 2 keeps as it is: the report of a dry run and of an
// applied merge, the production prompt, and every refusal's words.
// Each case runs on the world of test/job-merge-kit.mjs, under keys of
// its own so its order ids never change. Their answers were captured
// into test/job-merge-today.json from the code before phase 4, by a
// script, never by hand.

import { confirmation, confirmed } from "../bin/confirm.mjs";
import {
  closeLedger, creditKey, getLedger,
} from "../netlify/functions/lib/credit.mjs";
import { saveCheckout } from "../netlify/functions/lib/records.mjs";
import pins from "./job-merge-today.json" with { type: "json" };
import { FROM, INTO, LATER, merge, place, world } from "./job-merge-kit.mjs";

export const TODAY = pins;

const keyOf = (n) => `00000000-0000-4000-9300-${String(n).padStart(12, "0")}`;
const OTHER = "pat.other@example.com";

// A merge's answer: its report, or the words it refused with.
const answer = (run) => run().then((report) => ({ report }),
  (error) => ({ refused: error.message }));

// The source's or the target's ledger frozen toward another address,
// as a move cut short after its freeze leaves it.
const frozen = async (w, email) => {
  const ledger = await getLedger(w.stores, email);

  await w.stores.customers.set(creditKey(email), {
    ...ledger, movingTo: OTHER, movingSince: LATER.toISOString(),
  });
};

// A world with two orders of its own, one paid with both balances.
const ordered = async (n) => {
  const w = await world();

  await place(w, { credit: true, gift: true, key: keyOf(n) });
  await place(w, { key: keyOf(n + 1) });

  return w;
};

// Each refusal, by what it is: the world it meets, and the merge.
const REFUSALS = {
  "the same address": async () => {
    const w = await world();

    return answer(() => merge(w, { into: FROM }));
  },
  "no source record": async () => {
    const w = await world();

    return answer(() => merge(w, { from: "nobody@example.com" }));
  },
  "no account to merge into": async () => {
    const w = await world();

    return answer(() => merge(w, { into: "nobody@example.com" }));
  },
  "a Venmo payment under way": async () => {
    const w = await world();

    await saveCheckout(w.stores, {
      key: "k1", attempt: 1, at: LATER.toISOString(),
      order: { id: "D", customer: { email: FROM } }, paypalOrderId: "PPO-1",
    });

    return answer(() => merge(w));
  },
  "the target's ledger closing": async () => {
    const w = await world();

    await closeLedger(w.stores, INTO, { now: LATER });

    return answer(() => merge(w));
  },
  "the target's ledger moving": async () => {
    const w = await world();

    await frozen(w, INTO);

    return answer(() => merge(w));
  },
  "the source's ledger moving elsewhere": async () => {
    const w = await world();

    await frozen(w, FROM);

    return answer(() => merge(w));
  },
};

// The production prompt for `customers merge FROM INTO --apply`.
const prompt = async () => {
  const command = { group: "customers", action: "merge", rest: [FROM, INTO],
    flags: { apply: true } };
  const asked = [];

  await confirmed(command, { context: "production", flags: { apply: true },
    ask: async (question) => {
      asked.push(question);

      return "no";
    }, say: () => {} });

  return { phrase: confirmation(command).phrase, asked };
};

export const CASES = {
  dryRun: async () => {
    const w = await ordered(1);

    return { w, seen: await answer(() => merge(w, { apply: false })) };
  },
  applied: async () => {
    const w = await ordered(3);

    return { w, seen: await answer(() => merge(w)) };
  },
  prompt: async () => ({ seen: await prompt() }),
  ...Object.fromEntries(Object.entries(REFUSALS).map(([name, run]) => [
    `refused: ${name}`, async () => ({ seen: await run() }),
  ])),
};
