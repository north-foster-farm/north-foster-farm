// `bin/nff giftcards ...` (#1029, docs/gift-cards.md): the farm's gift
// card commands, on the library in netlify/functions/lib/giftcards.mjs.
//
//   issue     a card the farm sold (or enters from paper), emailed to
//             its recipient unless --no-send or a later --on
//   show      one card: value, balance, state, what was spent
//   list      every card, one line each; --held, the held ones
//   redeem    takes whole dollars off a card at the stall
//   claim     adds a card's balance to an account for its holder
//   void      stops a card
//   resend    a lost card's new code, emailed; the old code stops
//   send      a card held by its inbox's count, emailed now
//   report    the register, by year, with what is outstanding
//   print     blank cards for a market, on one PDF sheet
//   activate  gives a blank card its value when it is sold
//
// A sale by hand (`issue` or `activate` with `--paid`) is in Square
// once (bin/giftcard-sale.mjs). `issue`, `print` and `activate` take
// --dry-run, which says what would happen and changes nothing. Every
// write is logged by the library and asked for on production
// (bin/confirm.mjs). A plain code is shown only where a command must
// hand one over: `issue --no-send`. Keep it off GitHub.
//
// Over the 300-line file limit by the exception logged on #791 (Rule
// exceptions log), which ends with #1145 (Split giftcard-records.mjs to
// meet the size limits).

import {
  closeSync, fchmodSync, openSync, unlinkSync, writeSync,
} from "node:fs";
import { userInfo } from "node:os";

import terms from "../data/delivery.json" with { type: "json" };
import { dollars } from "../assets/scripts/order/lib/totals.mjs";
import { instant, today } from "../assets/scripts/order/lib/zoned.mjs";
import {
  CAPS, PAID, activateCard, cardBalance, checkActivation, checkCount,
  claimCard, claimSale, finishSale, getCard, issueCard, printCards,
  reissueCode, reportCards, saleHolder, saleTaken, spendCard, voidCard,
} from "../netlify/functions/lib/giftcards.mjs";
import { sheetPdf } from "../netlify/functions/lib/giftcard-pdf.mjs";
import { sendHeld } from "../netlify/functions/lib/giftcard-cart.mjs";
import { heldCards } from "../netlify/functions/lib/giftcard-held.mjs";
import {
  addressOf, sendCard, sendNewCode, tellAdded,
} from "../netlify/functions/lib/giftcard-emails.mjs";
import {
  checkAmount, checkNumber, holdNumber, releaseNumber, shownCode,
} from "../netlify/functions/lib/giftcard-records.mjs";
import { log } from "../netlify/functions/lib/log.mjs";
import { sendMail } from "../netlify/functions/lib/mail.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { refuseMergedAway } from "../netlify/functions/lib/merge-job.mjs";
import { mailLinks } from "../netlify/functions/lib/site.mjs";
import {
  PAYMENT, findSale, heldSale, recordSale, saleKey, squareSaleKey,
} from "./giftcard-sale.mjs";

export const USAGE = "bin/nff giftcards issue --amount N --to EMAIL " +
  "[--to-name NAME] [--buyer EMAIL] [--buyer-name NAME] [--message TEXT] " +
  "[--on YYYY-MM-DD] [--number YYYY-NNN|YYYY-NNNN] [--sold YYYY-MM-DD] " +
  "[--paid cash|venmo|check|card] [--square-order ID] [--no-send] " +
  "[--dry-run] | show <number> | list [--held] | " +
  "redeem <number> --amount N [--note TEXT] | " +
  "claim <number> --to EMAIL [--new-address] | " +
  "void <number> [--reason TEXT] [--refunded] | resend <number> " +
  "[--to EMAIL] | send <number> [--to EMAIL] [--resume] | " +
  "report [--year YYYY] | print --count N --out FILE " +
  "[--dry-run] | activate <number> --amount N --paid " +
  "cash|venmo|check|card [--buyer EMAIL] [--buyer-name NAME] " +
  "[--square-order ID] [--dry-run]";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const DRY = "Nothing changed: this was a dry run.";

const valued = (flags, name) => {
  const value = flags[name];

  if (value === true) throw new Error(`--${name} needs a value.`);

  return value === undefined || value === null ? null : String(value);
};

const flagOn = (value) => !!value && value !== "false";

// --amount in whole dollars, as cents. The library holds the caps.
const centsOf = (flags) => {
  const raw = valued(flags, "amount");

  if (!raw || !/^-?\d+$/.test(raw.trim())) {
    throw new Error("--amount is a whole number of dollars, such as 50.");
  }

  return Number(raw) * 100;
};

const dayOf = (flags, name) => {
  const value = valued(flags, name);

  if (value && !DAY.test(value)) {
    throw new Error(`--${name} is a date, YYYY-MM-DD.`);
  }

  return value;
};

const numberOf = (rest) => {
  if (!rest[0]) throw new Error(`Usage: ${USAGE}`);

  return rest[0];
};

const cardOf = async (stores, number) => {
  const card = await getCard(stores, number);

  if (!card) throw new Error(`No gift card ${number}.`);

  return card;
};

const whoOf = (flags, email, name) => {
  const address = valued(flags, email);

  return address ? { email: address, name: valued(flags, name) || "" } : null;
};

// How a sale was paid, from --paid and --square-order, checked before
// anything is written. -> { paid, order } or null for no --paid
const paidOf = (flags) => {
  const paid = valued(flags, "paid");
  const order = valued(flags, "square-order");

  if (!paid) {
    if (order) {
      throw new Error("--square-order needs --paid, saying how the sale " +
        `was paid: ${PAID.join(", ")}. Nothing changed.`);
    }

    return null;
  }
  if (!PAID.includes(paid)) {
    throw new Error(`--paid is one of ${PAID.join(", ")}. Nothing changed.`);
  }
  if (paid === "card" && !order) {
    throw new Error("A card payment is rung up in Square, so --paid card " +
      "needs that sale's --square-order <id>. Nothing changed.");
  }

  return { paid, order };
};

// A sale given with --square-order, read and checked, kept on `sale`
// as `found`: refused when another card holds it, the dry run too.
// `key` is the command's: the same command run again after a failure
// finds the sale its own.
const checkSale = async (stores, sale, { amount, key, env, now }) => {
  if (!sale || !sale.order) return;
  sale.found = await findSale({
    orderId: sale.order, amount, env,
    held: await saleHolder(stores, sale.order, { key, now }),
  });
};

// The sale claimed for card `number` before the card is written, so
// two commands at once on one sale make one card (#1044).
const holdSale = async (stores, sale, { key, number, now }) => {
  if (!sale || !sale.order) return;

  const held = await claimSale(stores, sale.order, { key, number, now });

  if (held) heldSale(sale.order, held);
};

// The claim read again just before the card is written: refused when
// another command took it over meanwhile.
const stillOurs = async (stores, sale, { key }) => {
  if (!sale || !sale.order) return;

  const held = await saleTaken(stores, sale.order, { key });

  if (held) heldSale(sale.order, held);
};

// The sale's claim let go of once its card is done.
const settle = async (stores, sale, { number, now }) => {
  if (sale && sale.order) {
    await finishSale(stores, sale.order, { number, now });
  }
};

// The sale in Square, keyed on its number and `key`: the order given
// with --square-order, read, or one written for it. -> its ids

const inSquare = (sale, { number, amount, buyer, key, env }) => (sale.order
  ? sale.found
  : recordSale({
    number, amount, buyer, paid: sale.paid, key: squareSaleKey(number, key),
    env,
  }));

const describe = (card) => `${card.number}  ${
  card.held ? "held" : card.status}  value ${
  dollars(card.amount)}  balance ${dollars(cardBalance(card))}${
  card.soldAt ? `  sold ${card.soldAt.slice(0, 10)}` : ""}  ${card.origin}`;

// What issue enters, from its flags.
const saleOf = (flags, { now, by }) => {
  const on = dayOf(flags, "on");
  const sold = dayOf(flags, "sold");

  return {
    amount: checkAmount(centsOf(flags)),
    buyer: whoOf(flags, "buyer", "buyer-name"),
    recipient: whoOf(flags, "to", "to-name"),
    message: valued(flags, "message") || "",
    deliverOn: on && on > today(now, terms.timeZone) ? on : null,
    origin: "farm", now, number: checkNumber(valued(flags, "number")),
    soldAt: sold ? instant(sold, 12, 0, terms.timeZone).toISOString() : null,
    actor: by,
  };
};

// The card's email, now or on its send day, or its code shown here.
// A card an earlier run made has no code in hand: one not sent yet
// gets a new one.
const deliver = async ({ stores, flags, out, env, mail, now }, made) => {
  const { card } = made;

  if (card.deliverOn && card.deliverOn > today(now, terms.timeZone)) {
    out(`It goes to its recipient on ${card.deliverOn}, from 8:00 AM.`);

    return;
  }
  if (!made.code && (card.delivery || flagOn(flags["no-send"]))) return;

  const { code } = made.code ? made
    : await reissueCode(stores, card.number, { now });

  if (flagOn(flags["no-send"])) {
    out(`Nothing sent. Its code, shown this once: ${shownCode(code)}`);
  } else if (addressOf(card)) {
    await sendCard(stores, (await getCard(stores, card.number)), code, {
      env, mail, now,
    });
    out(`Sent to ${maskEmail(addressOf(card))}.`);
  } else {
    out(`No address to send it to. Its code: ${shownCode(code)}`);
  }
};

const issue = async (ctx) => {
  const { stores, flags, out, env, now, by } = ctx;
  const sale = saleOf(flags, { now, by });
  const paid = paidOf(flags);
  // The sale's key holds no date: a rerun on a later day finds the
  // card and the Square sale this one made.
  const key = `farm-${saleKey({ ...sale, now: null, actor: null, paid })}`;

  // A sale in Square is checked before anything is written, then the
  // number, so a sale written to Square can be keyed on it.
  await checkSale(stores, paid, { amount: sale.amount, key, env, now });
  if (flagOn(flags["dry-run"])) {
    out(`Would issue a ${dollars(sale.amount)} gift card${
      sale.recipient ? ` to ${maskEmail(sale.recipient.email)}` : ""}${
      paid && paid.order ? `, its sale Square order ${paid.order}` : ""}${
      paid && !paid.order ? `, its sale written to Square as ${paid.paid}`
        : ""}. ${DRY}`);

    return;
  }

  const number = sale.number || await holdNumber(stores, { key, now });

  await holdSale(stores, paid, { key, number, now });

  const square = paid ? await inSquare(paid, {
    number, amount: sale.amount, buyer: sale.buyer, key, env,
  }) : null;

  await stillOurs(stores, paid, { key });

  const made = await issueCard(stores, {
    ...sale, number, key, square,
    payment: paid ? PAYMENT[paid.paid] : null,
  });

  out(made.code ? `Issued gift card ${made.card.number} (${
    made.card.receipt}), ${dollars(made.card.amount)}.`
    : `Gift card ${made.card.number} was issued for this sale already.`);
  await deliver(ctx, made);
  // Last: until here, the same command run again finishes this card.
  await settle(stores, paid, { number: made.card.number, now });
  if (!sale.number) await releaseNumber(stores, { key, now });
};

const show = async ({ stores, rest, out }) => {
  const card = await cardOf(stores, numberOf(rest));

  out(describe(card));
  for (const s of card.spent) {
    out(`  spent ${dollars(s.amount)} on ${s.at.slice(0, 10)}${
      s.note ? `  ${s.note}` : ""}`);
  }
  if (card.claimed) {
    out(`  added to ${maskEmail(card.claimed.email || "")} on ${
      card.claimed.at.slice(0, 10)}, ${dollars(card.claimed.amount)}`);
  }
  if (card.voided) out(`  voided on ${card.voided.at.slice(0, 10)}`);
};

// How long ago `at` was, in minutes, hours or days.
const ago = (at, now) => {
  const minutes = Math.floor((now - Date.parse(at)) / 60_000);
  const [n, unit] = [[minutes, "minute"], [Math.floor(minutes / 60), "hour"],
    [Math.floor(minutes / 1440), "day"]][
    Number(minutes >= 60) + Number(minutes >= 2880)];

  return `${n} ${unit}${n === 1 ? "" : "s"}`;
};

// One held card, for the farm to send: no code, the address masked.
const heldLine = ({ number, card, at }, now) => `${number}  ${
  dollars(card.amount)}  send day ${card.deliverOn}  held ${ago(at, now)
}  to ${maskEmail(addressOf(card))}  order ${card.order}`;

const listHeld = async ({ stores, out, now }) => {
  const { held } = await heldCards(stores);

  for (const entry of held) out(heldLine(entry, now));
  if (!held.length) out("No gift cards are held.");
};

const list = async ({ stores, flags, out, now }) => {
  if (flagOn(flags.held)) {
    await listHeld({ stores, out, now });

    return;
  }

  const { cards } = await reportCards(stores);

  for (const row of cards) {
    out(describe(await getCard(stores, row.number)));
  }
  if (!cards.length) out("No gift cards.");
};

const redeem = async ({ stores, rest, flags, out, now, by }) => {
  const card = await spendCard(stores, numberOf(rest), {
    amount: centsOf(flags), note: valued(flags, "note") || "", by, now,
  });

  out(`Took ${dollars(centsOf(flags))} off ${card.number}. ${
    dollars(cardBalance(card))} left.`);
};

// Why a claim was not made, and what to do, for each answer.
const NOT_ADDED = {
  invalid: (n) => `Gift card ${n} can't be added: it is blank, void, ` +
    "spent or on another account. Check it with `giftcards show " +
    `${n}\`.`,
  already: (n) => `Gift card ${n} is on that account already. Nothing ` +
    "changed.",
  "over_cap": (n) => `Gift card ${n} would take that account's gift card ` +
    `balance past $${CAPS.accountMax}. Nothing changed. Add it once some ` +
    "of the balance is spent, or to another account.",
  moving: (n) => `That account's balance is moving to a new email ` +
    `address, so gift card ${n} wasn't added. Run this again in a minute.`,
  closing: (n) => `That account is being deleted, so gift card ${n} ` +
    "wasn't added. It keeps its value.",
};

const claim = async ({ stores, rest, flags, out, env, mail, now, by }) => {
  const email = valued(flags, "to");

  if (!email) throw new Error("--to names the account's email address.");

  const number = numberOf(rest);

  // A merge's source left with no account (the merge's criterion 29).
  await refuseMergedAway(stores, email, {
    newAddress: flagOn(flags["new-address"]), card: number,
  });

  const result = await claimCard(stores, number, { email, now, by });

  if (result.status !== "added") {
    throw new Error((NOT_ADDED[result.status] || NOT_ADDED.invalid)(number));
  }
  await tellAdded(stores, email, result, { env, mail, now });
  out(`Added ${dollars(result.amount)} from ${result.number} to ${
    maskEmail(email)}.`);
};

const stop = async ({ stores, rest, flags, out, now, by }) => {
  const card = await voidCard(stores, numberOf(rest), {
    reason: valued(flags, "reason") || "", now, by,
    refunded: flagOn(flags.refunded),
  });

  out(`Voided ${card.number}. ${dollars(card.voided.amount)} no longer ` +
    "spendable.");
};

const resend = async ({ stores, rest, flags, out, env, mail, now, by }) => {
  const number = numberOf(rest);
  const card = await cardOf(stores, number);
  const to = valued(flags, "to") || addressOf(card);

  if (!to) throw new Error(`Gift card ${number} has no address. Use --to.`);

  const fresh = await reissueCode(stores, number, { now });

  await sendNewCode(stores, fresh.card, fresh.code, { to, env, mail, now });
  log.info({
    event: "giftcard.resend", by, card: number, target: maskEmail(to),
    codes: fresh.card.codes,
  });
  out(`Sent ${number}'s new code to ${maskEmail(to)}. The old code no ` +
    "longer works.");
};

// How a card was paid, and the Square order its sale is, if any.
const paidLine = (row) => `${row.payment ? `paid ${row.payment.method}`
  : "unpaid"}${row.square && row.square.orderId
  ? `  square order ${row.square.orderId}` : ""}`;

const report = async ({ stores, flags, out, now }) => {
  const year = valued(flags, "year");
  const { cards, onCards, onAccounts, outstanding } = await reportCards(
    stores, { year, now }
  );

  for (const r of cards) {
    out(`${r.number}  ${r.origin}  ${paidLine(r)}  sold ${
      r.soldAt ? r.soldAt.slice(0, 10) : "(blank)"}  value ${
      dollars(r.amount)}  spent ${dollars(r.spent)}  claimed ${
      dollars(r.claimed)}  voided ${dollars(r.voided)}  balance ${
      dollars(r.balance)}`);
  }
  out(year ? `Outstanding on ${year}'s cards not yet added to an account: ${
    dollars(outstanding)}`
    : `Outstanding: ${dollars(outstanding)}, ${dollars(onCards)} on cards ` +
      `not yet added to an account and ${dollars(onAccounts)} on accounts`);
};

// The sheet's file, opened for its owner alone and only if nothing is
// there, before any card is made. -> the file descriptor
const sheetFile = (file) => {
  try {
    const fd = openSync(file, "wx", 0o600);

    fchmodSync(fd, 0o600);

    return fd;
  } catch (error) {
    throw new Error(error.code === "EEXIST"
      ? `${file} is there already. Give --out a new file. Nothing printed.`
      : `Can't write ${file} (${error.code}). Give --out a file in a ` +
        "folder that exists. Nothing printed.", { cause: error });
  }
};

const print = async ({ stores, flags, out, env, now, by }) => {
  const file = valued(flags, "out");

  if (!file) throw new Error("--out names the PDF to write.");

  const count = checkCount(Number(valued(flags, "count")));

  if (flagOn(flags["dry-run"])) {
    out(`Would print ${count} blank cards to ${file}. ${DRY}`);

    return;
  }

  const fd = sheetFile(file);

  try {
    const { cards, codes } = await printCards(stores, { count, now, by });

    writeSync(fd, sheetPdf(cards, codes, { site: mailLinks(env).site }));
    closeSync(fd);
    out(`Printed ${cards.length} blank cards, ${cards[0].number} to ${
      cards.at(-1).number}, to ${file}.`);
  } catch (error) {
    closeSync(fd);
    unlinkSync(file);
    throw error;
  }
};

const activate = async ({ stores, rest, flags, out, env, now, by }) => {
  const number = numberOf(rest);
  const amount = centsOf(flags);
  const paid = paidOf(flags) || { paid: null, order: null };
  const card = await getCard(stores, number);

  checkActivation(card, { number, amount, paid: paid.paid });

  const buyer = whoOf(flags, "buyer", "buyer-name");
  const key = saleKey({ number, createdAt: card.createdAt, amount, paid,
    buyer });

  await checkSale(stores, paid, { amount, key, env, now });
  if (flagOn(flags["dry-run"])) {
    out(`Would activate ${number} for ${dollars(amount)}, paid ${
      paid.paid}${paid.order ? `, its sale Square order ${paid.order}`
      : ", the sale written to Square"}. ${DRY}`);

    return;
  }

  await holdSale(stores, paid, { key, number, now });

  const square = await inSquare(paid, { number, amount, buyer, key, env });

  await stillOurs(stores, paid, { key });

  const done = await activateCard(stores, number, {
    amount, paid: paid.paid, square, now, by,
  });

  await settle(stores, paid, { number, now });

  out(`Activated ${done.number} for ${dollars(amount)}.`);
};

// `bin/nff giftcards send <number>`: a card its inbox's count held,
// emailed now, counting nothing. --resume passes the card's park
// (docs/resumable-jobs.md, "A card's send, its count and its hold"),
// and --to gives a card with no address one first.
const send = async ({ stores, rest, flags, out, env, mail, now, by }) => {
  const number = numberOf(rest);

  await sendHeld(stores, number, {
    env, mail, now, by, resume: flagOn(flags.resume),
    to: valued(flags, "to") || "",
  });
  out(`Sent gift card ${number} to its recipient.`);
};

const ACTIONS = {
  issue, show, list, redeem, claim, void: stop, resend, send, report,
  print, activate,
};
const READS = new Set(["show", "list", "report"]);

// -> what the command did, said through `out`. `confirm(command)`
// resolves true to go ahead; a dry run changes nothing and is not
// asked for.
export const giftcardsCommand = async (action, rest, {
  stores, flags = {}, out, confirm = async () => true, env = process.env,
  mail = sendMail, now = new Date(),
} = {}) => {
  const run = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;

  if (!run) throw new Error(`Usage: ${USAGE}`);
  if (!READS.has(action) && !flagOn(flags["dry-run"])
    && !await confirm({ group: "giftcards", action, rest })) return undefined;

  return run({
    stores, rest, flags, out, env, mail, now, by: userInfo().username,
  });
};
