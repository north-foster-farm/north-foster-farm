// A card's own email, sent as one resumable job, `giftcard-send`
// (docs/resumable-jobs.md, "A card's send, its count and its hold"),
// whoever asks: the jobs run on the card's day (`due`), the send at
// payment (`order`), the count taken at payment without a send
// (`count`) and the farm's `bin/nff giftcards send` (`farm`). Its steps
// are the count, then the card held or the card sent, each one write,
// so a run cut short at any point is finished by the next one. The
// code comes from a seed and the code secret, so a rerun sends the
// same code under the same key.

import { randomBytes } from "node:crypto";

import terms from "../../../data/delivery.json" with { type: "json" };
import { today } from "../../../assets/scripts/order/lib/zoned.mjs";
import { currentAddress } from "./closed-address.mjs";
import { closeWhenSent } from "./giftcard-close.mjs";
import { addressOf, mailCard, noted } from "./giftcard-emails.mjs";
import {
  listHeld, markHeld, tellHeld, unhold,
} from "./giftcard-held.mjs";
import { holdsCard, takeSend } from "./giftcard-limit.mjs";
import {
  codeFor, codeSecretSet, deliveryDue, deliveryOwed, getCard, hashCode,
  openCards, openKey, setCardCode, swapCard,
} from "./giftcard-records.mjs";
import { forgetLine, scrubSent } from "./giftcard-scrub.mjs";
import {
  End, Park, Refuse, defineJob, readJob, runJob,
} from "./job-base.mjs";
import { log } from "./log.mjs";
import { maskEmail } from "./mask.mjs";

// Who asked, as the record has it: a run that carries on a record
// sends under the record's own terms.
const viaOf = ({ record }) => record.terms.via;

// Whether the card is owed its email on `now`'s day, at any hour.
const dueBy = (card, now) => deliveryOwed(card)
  && card.deliverOn <= today(now, terms.timeZone);

// The day check each caller makes: the card's day and 8 AM for the
// jobs, its day at any hour at payment, owed at all for the farm.
const onTime = (via, card, now) => {
  if (via === "due") return deliveryDue(card, now);
  if (via === "farm") return deliveryOwed(card);

  return dueBy(card, now);
};

const seed = () => randomBytes(32).toString("hex");

// Who may send, today's checks for each, and the seed for the code.
const checkSend = async (ctx) => {
  const { stores, input, now, env } = ctx;
  const via = viaOf(ctx);
  const card = await getCard(stores, input.number);

  if (card && card.status === "void") throw new Refuse("void");
  if (!onTime(via, card, now)) throw new Refuse("not-due");
  if (card.held && via !== "farm") throw new Refuse("held");
  // A card owed and paid for, with nowhere to go, waits for the farm.
  if (!addressOf(card)) {
    log.error({
      event: "giftcard.send_failed", card: input.number,
      error: "The card has no address to send it to.",
    });
    throw new Park("no-address", { card: input.number,
      ...(card.order ? { order: card.order } : {}) });
  }
  if (via !== "count" && !codeSecretSet(env)) {
    throw new Park("no-secret", { card: input.number });
  }

  return { out: { via, held: false, first: false, wasHeld: !!card.held,
    seed: seed() } };
};

// A card owed its email whose code was replaced with no job record
// (`codes` above one): `deliverDue` set that code before an email that
// may have gone. Taken on parked at `email`, with the count done when
// the inbox's count holds the card already. A card the start would
// refuse or park is left to it.
const adoptLegacySend = async (ctx) => {
  const { stores, input, env } = ctx;
  const via = viaOf(ctx);
  const card = await getCard(stores, input.number);
  const takes = deliveryOwed(card) && (card.codes || 0) > 1
    && !!addressOf(card) && (!card.held || via === "farm")
    && (via === "count" || codeSecretSet(env));

  if (!takes) return null;

  const counted = !!card.order
    && await holdsCard(stores, addressOf(card), input.number);

  return {
    out: { via, held: false, first: false, wasHeld: !!card.held,
      seed: seed(), legacy: true },
    done: ["code", ...(counted ? ["count"] : [])], started: ["email"],
  };
};

// The inbox's count, one conditional write (takeSend), which finds a
// card counted at payment and counts it once. The farm's send, and a
// card with no order, count nothing.
const count = async ({ stores, input, state, now }) => {
  const card = await getCard(stores, input.number);

  if (state.via === "farm" || !card.order) return {};

  const taken = await takeSend(stores, addressOf(card),
    { card: input.number, now });

  return { out: { held: !taken.sent, first: taken.first } };
};

// The card's open mark for the jobs (giftcard-open/<number>) dropped,
// unless a claimed grant is still owed: the jobs finish that.
const unmark = async ({ stores, input }) => {
  const card = await getCard(stores, input.number);

  if (!(card && card.claimed && !card.claimed.grantedAt)) {
    await stores.orders.delete(openKey(input.number));
  }
};

const codeOf = ({ state, input, env }) => codeFor(state.seed, input.number,
  { env });

// The card, read again before its code is set or its email goes: one
// voided meanwhile, as a refund does, ends the job with nothing sent.
// -> the card
const live = async (stores, number) => {
  const card = await getCard(stores, number);

  if (!card || card.status === "void") throw new End("void", { card: number });

  return card;
};

// The card's code, from the seed and the secret, the same on every run.
const setCode = async (ctx) => {
  await live(ctx.stores, ctx.input.number);
  await setCardCode(ctx.stores, ctx.input.number, codeOf(ctx),
    { now: ctx.now });
};

// Sent under `giftcard-<number>-giftCard-<codes>`, so the same code
// goes under the same key on any rerun. A card whose code is no longer
// this run's means another code may have gone: the job parks, and goes
// on with a new code only when the farm passes the park.
const emailCard = async (ctx) => {
  const { stores, input, state, env, mail, again, passed, now } = ctx;
  let card = await live(stores, input.number);
  const code = codeOf(ctx);

  if (card.codeHash !== hashCode(code)) {
    if (again && !passed) {
      throw new Park(state.legacy ? "maybe-sent" : "secret-changed",
        { card: input.number });
    }
    card = await setCardCode(stores, input.number, code, { now });
  }
  // A recipient's closed address sends to the new one, under the same
  // key, so the card goes once (lib/closed-address.mjs).
  await mailCard(card, code, {
    key: `giftcard-${input.number}-giftCard-${card.codes}`, env, mail,
    to: await currentAddress(stores, addressOf(card)),
  });
};

// The send noted on the card: delivery, a pending card active, `held`
// cleared. A card that shows it already changes and logs nothing.
const markSent = async ({ stores, input, state, now, runner, by }) => {
  const card = await swapCard(stores, input.number, (stored) => (stored
    .delivery ? null : noted(stored, "giftCard", now)));

  if (!card) return;
  log.info({
    event: "giftcard.sent", card: input.number, on: card.deliverOn,
    target: maskEmail(addressOf(card)),
  });
  if (runner === "cli") {
    log.info({
      event: "giftcard.send", by, card: input.number,
      before: { held: state.wasHeld }, after: { held: false },
    });
  }
};

// A held card the farm sent, listed as held no more.
const dropHeldEntry = async ({ stores, input, state }) => {
  if (state.wasHeld) await unhold(stores, input.number);
};

// The order's line for a card a deletion marked, naming nobody now
// that the card has gone, before the mark goes with the card's scrub.
const scrubLine = async ({ stores, input, now }) => {
  await forgetLine(stores, input.number, { now });
};

const scrub = async ({ stores, input, now }) => {
  await scrubSent(stores, input.number, { now });
};

// The card's order closed when it was an order of emailed cards alone
// and this card its last.
const closeOrder = async ({ stores, input, now }) => {
  const card = await getCard(stores, input.number);

  if (card && card.order) await closeWhenSent(stores, card.order, now);
};

const HOLD = [
  { name: "hold", run: markHeld },
  { name: "list", run: listHeld },
  { name: "unmark", run: unmark },
  { name: "tell", outside: true, run: tellHeld },
];

const SENT = [
  { name: "code", run: setCode },
  { name: "email", outside: true, run: emailCard },
  { name: "sent", run: markSent },
  { name: "unhold", run: dropHeldEntry },
  { name: "scrub-line", run: scrubLine },
  { name: "scrub", run: scrub },
  { name: "unmark", run: unmark },
  { name: "close", run: closeOrder },
];

const branch = (state) => {
  if (state.held) return HOLD;

  return state.via === "count" ? [] : SENT;
};

export const SEND = defineJob({
  name: "giftcard-send",
  key: ({ number }) => number,
  subject: ({ number }) => ({ card: number }),
  terms: ({ via }) => ({ via }),
  // Any send meets an unfinished send of the card under the record's
  // own terms. A count meets only a count.
  matches: (record, input) =>
    (record.terms.via === "count") === (input.via === "count"),
  recall: async (stores, record) => ({ number: record.key,
    ...record.terms }),
  adopt: adoptLegacySend,
  rerun: "bin/nff giftcards send <key>",
  parks: ["no-secret", "no-address", "maybe-sent", "secret-changed"],
  start: checkSend,
  steps: (state) => [{ name: "count", run: count }, ...branch(state)],
});

// The options a caller with one business `now` runs the job under. Its
// claim runs on `clock`, real time unless the jobs run gives its own,
// so a moved business clock never moves a lease.
export const sendOptions = ({ env = process.env, mail, now = new Date(),
  clock = () => new Date(), runner = "request",
  by = runner === "jobs" ? "jobs" : "site", resume = false }) => ({
  clock, now: () => now, env, mail, runner, by, resume,
});

// The card's send, run for `via`. -> the job's result
export const sendCardJob = (stores, number, via, options) => runJob(stores,
  SEND, { number, via }, sendOptions(options));

// Whether the card's send has stopped and waits for the farm. ->
// whether its job is parked
export const sendStopped = async (stores, number) =>
  !!(await readJob(stores, SEND.name, number))?.parked;

// Whether a result is a card sent.
export const wasSent = (result) => result.status === "done"
  && !result.state.held && result.state.via !== "count";

// Whether the jobs start a card's send: due, not held, and with no
// send of it left unfinished, which the jobs' sweep alone goes on with,
// so one jobs run tries a card's email once.
const startable = async (stores, { number, card }, now) =>
  deliveryDue(card, now) && !card.held
  && !await readJob(stores, SEND.name, number);

// Every emailed card whose send day has come, for the jobs. -> the
// numbers sent
export const deliverDue = async (stores, options = {}) => {
  const now = options.now || new Date();
  const sent = [];

  for (const open of await openCards(stores)) {
    if (!await startable(stores, open, now)) continue;

    const result = await sendCardJob(stores, open.number, "due",
      { ...options, now, runner: "jobs" });

    if (wasSent(result)) sent.push(open.number);
  }

  return sent;
};
