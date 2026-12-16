// A typed confirmation before bin/nff changes production (#268, rec
// 9): anything that cancels, refunds or deletes, changes an order, a
// customer, a pass or the stock, sends to customers, or switches the
// site or its schedule, asks for the thing it acts on, typed out,
// unless --yes says a script has already decided. Staging and a local
// run ask only for a rule marked `always`. `sessions end-all` and
// `env push` ask for themselves.

import { maskEmail } from "../netlify/functions/lib/mask.mjs";

// What each command acts on, by "group action". `target` names the
// word to type; `apply` is true for a command that only reports until
// --apply (then it asks only with the flag); `only` names a flag
// without which the command only reads; `when` is a test of the
// words after the action, for a command only some of whose forms act.
// `does` may be a function of those words, for a prompt that names
// more than the one typed. `typed` is which of those words to type,
// the first by default, and `always` asks on every context.
//
// Left unguarded on purpose: `passes issue`, which only adds a pass
// that `passes revoke` takes back. `square deletions status` changes
// nothing.
const DESTRUCTIVE = {
  "orders cancel": { does: "cancel and maybe refund order" },
  "orders refund": { does: "refund order" },
  "orders delete": { does: "delete order" },
  "orders change": { does: "change the pickup or delivery of order",
    unless: "dry-run" },
  "orders move": { does: "move the delivery of order" },
  // Makes an order in Square and the stores, and may record money
  // (#181); it names no id yet, so the command itself is typed.
  "orders create": { does: "make an order for a customer, running",
    unless: "dry-run", whole: true },
  "orders pay": { does: "record money in Square on order" },
  "orders fulfil": { does: "mark order delivered" },
  "orders fulfill": { does: "mark order delivered" },
  "orders attempted": { does: "mark order attempted" },
  "returns resolve": { does: "resolve the return on order" },
  "customers delete": { does: "delete customer" },
  "customers set": { does: "change the details of", unless: "dry-run" },
  "address approve": { does: "approve the delivery address of" },
  "address deny": { does: "deny the delivery address of" },
  "passes revoke": { does: "revoke the pass" },
  // What a customer pays from now on (#514).
  "perks add": { does: "grant a perk to" },
  "perks remove": { does: "end a perk of" },
  // A link that grants a perk to whoever follows it (#718).
  "invite add": { does: "make an invite link for the perk" },
  "invite revoke": { does: "revoke the invite" },
  // Gift cards (#1029): money a customer paid for, and its code.
  "giftcards issue": { does: "issue and send a gift card, running",
    whole: true },
  "giftcards redeem": { does: "take value off the gift card" },
  "giftcards claim": { does: "add to an account the gift card" },
  "giftcards void": { does: "void the gift card" },
  "giftcards resend": { does: "replace and email the code of the gift card" },
  // An address for a card that has none, then its email (#1072).
  "giftcards send": { does: (rest, flags) => "give the address "
    + `${maskEmail(String(flags.to))} to, and email, the gift card`,
  only: "to" },
  "giftcards print": { does: "make blank gift cards, running",
    whole: true },
  "giftcards activate": { does: "activate the gift card" },
  // Replacing the code kills the link the host handed out (#471).
  "groups code": { does: "replace the code of the group" },
  "groups set": { does: "change the host of the group" },
  // Takes a member out of the group (#495).
  "groups remove": { does: "remove a member of the group" },
  // Reads a member's credit, and with --void voids it (#495).
  "groups credit": { does: "void the credit of", only: "void" },
  // Store credit from the farm, emailed to the account (#1029).
  "credit grant": { does: "grant store credit to" },
  // Prints the QR link, and with --rotate kills the long link the short
  // one led to (#495, #589).
  "groups qr": { does: "replace the sign-up link of the group",
    only: "rotate" },
  // Reads the members, and with --backfill logs those from before the
  // join log (#495).
  "groups members": { does: "backfill the join log of the group",
    only: "backfill" },
  // Makes a paid order in Square and the stores (#471).
  "groups walkin": { does: "record a walk-in sale, running",
    unless: "dry-run", whole: true },
  "groups reward": { does: "record the host's choice, running",
    whole: true },
  "groups close": { does: "close rounds and grant credit, running",
    whole: true },
  // A member's code on their record and their Square profile (#131).
  "members mint": { does: "mint the member code and set it in Square for",
    unless: "dry-run" },
  "members sync": { does: "mint member codes and set them in Square for "
    + "the group", unless: "dry-run" },
  "customers rename": { does: "move the account of", apply: true },
  // Moves records to the key their own address names (#758).
  "customers rekey": { does: "move misplaced customer records, running",
    apply: true, whole: true },
  "customers forget": { does: "erase the details of", apply: true },
  // The account that goes is the one typed (#776); the prompt names
  // both, so swapped arguments show (security, PR #780).
  "customers merge": {
    does: ([from, into]) => `merge ${from} into ${into}, keeping ${into} `
      + "and removing", apply: true,
  },
  "auth backfill-index": {
    does: "index every sign-in record by customer, running", apply: true,
    whole: true,
  },
  "stock set": { does: "set the stock count of" },
  "maintenance on": { does: "put the site in maintenance, running",
    whole: true },
  "maintenance off": { does: "take the site out of maintenance, running",
    whole: true },
  "maintenance rotate": { does: "kill every maintenance link, running",
    whole: true },
  "schedule set": { does: "replace the pickup schedule, running",
    whole: true },
  "jobs run": { does: "run every job, which emails customers, running",
    whole: true },
  // A resumable job (bin/jobs.mjs), by its key typed back. A drop
  // leaves money where it went, so it asks on every context.
  "jobs resume": { does: ([name]) => `run on the ${name} job`, typed: 1 },
  "jobs drop": { does: ([name]) => `drop the ${name} job`, typed: 1,
    always: true },
  "audience import": {
    does: "put the old list on farm news, emailing the welcomes unless "
      + "--skip, running",
    unless: "dry-run", whole: true,
  },
  "audience welcome": {
    does: "email the farm-news welcomes the old list is owed, running",
    unless: "dry-run", whole: true,
  },
  "audience remove": {
    does: "take out of our records the imported address", unless: "dry-run",
  },
  "audience apply": {
    does: "set names and erase the details of the addresses in the CSV, "
      + "running", unless: "dry-run", whole: true,
  },
  "audience sync": { does: "sync the audience, running",
    unless: "dry-run", whole: true },
  "migrate stranded-credit": {
    does: "re-address the orders whose credit a merge moved",
    apply: true, whole: true,
  },
  "migrate scheduled-pickup": {
    does: "rewrite every Stage 1 pickup order, running", unless: "dry-run",
    whole: true,
  },
  "square deletions": {
    does: "pause or resume the Square deletion jobs, running",
    when: ([word]) => word === "pause" || word === "resume", whole: true,
  },
  "jobs square": {
    does: "cancel the abandoned Square orders", apply: true, whole: true,
  },
  "jobs customers": {
    does: "delete the Square profiles of failed payments",
    apply: true, whole: true,
  },
};

// Every "group action" the gate covers, for the test that holds each
// command in bin/nff to it or to a list of those that change nothing.
export const GUARDED = Object.keys(DESTRUCTIVE);

// The word a rule asks to be typed, and whether it asks on every
// context.
const askedFor = (rule, { group, action, rest }) => ({
  phrase: rule.whole ? `${group} ${action}` : rest[rule.typed ?? 0],
  ...rule.always ? { always: true } : {},
});

// The context as a prompt names it.
const placeOf = (context) => (context || "development")
  .replace(/^./, (c) => c.toUpperCase());

// -> { does, phrase } for a command that needs a typed answer, or null.
// `phrase` is the order id, email address or SKU the command names, or
// the command itself for a sweep that names nothing.
export const confirmation = ({ group, action, rest = [], flags = {} }) => {
  const rule = DESTRUCTIVE[`${group} ${action}`];

  if (!rule || (rule.apply && !flags.apply)
    || (rule.only && !flags[rule.only])
    || (rule.when && !rule.when(rest))
    || (rule.unless && flags[rule.unless])) return null;

  const { phrase, ...everywhere } = askedFor(rule, { group, action, rest });

  return phrase ? {
    does: typeof rule.does === "function" ? rule.does(rest, flags)
      : rule.does,
    phrase, ...everywhere,
  } : null;
};

// Asks, when the command needs it on this context. -> true to go ahead.
// `ask(question)` resolves with the typed line, and is null when
// there is no terminal to type at.
export const confirmed = async (command, {
  context, flags = {}, ask, say = console.error,
}) => {
  const needed = flags.yes ? null : confirmation({ ...command, flags });

  if (!needed || (context !== "production" && !needed.always)) return true;
  if (!ask) {
    say(`${placeOf(context)}: this would ${needed.does} ${needed.phrase}. `
      + "There is no terminal to confirm at; pass --yes to go ahead.");

    return false;
  }

  const answer = await ask(
    `${placeOf(context)}: ${needed.does} ${needed.phrase}? `
    + `Type "${needed.phrase}" to go ahead: `
  );

  if (answer.trim() === needed.phrase) return true;
  say("Nothing changed.");

  return false;
};
