// The email a store credit grant sends its account (#1029, step 2):
// the amount, and why. Each grant is told once: the ledger marks it
// `toldAt` when its email has gone. Gift card money never gets this
// email. It has its own.

import { addressHash, listLatest } from "./address-key.mjs";
import { movingHashes } from "./closed-address.mjs";
import {
  CREDIT, getLedger, kindOf, leftOf, markTold,
} from "./credit.mjs";
import { groupOf, namedGroup } from "./groups.mjs";
import { log } from "./log.mjs";
import { sendMail } from "./mail.mjs";
import { maskEmail } from "./mask.mjs";
import { greetingName } from "./greeting.mjs";
import { getCustomer } from "./records.mjs";
import { mailLinks } from "./site.mjs";
import { creditGranted } from "./templates.mjs";

// The grants not yet told: store credit with something left, marked
// untold when made. A grant from before #1029 has no `toldAt` at all
// and is never told (QA on gift cards, step 2).
const untold = (ledger) => ledger.entries.filter((e) =>
  kindOf(e) === CREDIT && e.toldAt === null && leftOf(e) > 0);

// The name of the group whose orders earned a grant, as the farm set
// it, or none for the farm's own grant.
const groupNameOf = async (stores, entry) => {
  const group = entry.from && entry.from.kind !== "farm"
    ? groupOf(entry.from.group) : null;

  return group ? (await namedGroup(stores, group)).name : "";
};

// The grant's own key for its email, which a move to a new address
// keeps. A grant made before it had one is keyed by its address.
const noticeKeyOf = (email, entry) => entry.noticeKey
  || `${addressHash(email)}/${entry.id}`;

// One grant's email, then its mark.
const tellOne = async (stores, email, entry, { now, mail, env, name }) => {
  const message = creditGranted(entry, {
    name, groupName: await groupNameOf(stores, entry), links: mailLinks(env),
  });

  await mail({
    to: email, ...message,
    idempotencyKey: `credit-granted/${noticeKeyOf(email, entry)}`,
  }, { env, stores });
  await markTold(stores, email, entry.id, now);
  log.info({
    event: "credit.told", id: entry.id, amount: entry.amount,
    account: maskEmail(email),
  });
};

// Sends each grant on the account's ledger not yet told its email,
// and marks it. -> how many were sent.
export const tellGrants = async (stores, email, {
  now = new Date(), mail = sendMail, env = process.env,
} = {}) => {
  const grants = untold(await getLedger(stores, email));

  if (!grants.length) return 0;

  const name = greetingName(await getCustomer(stores, email));

  for (const entry of grants) {
    await tellOne(stores, email, entry, { now, mail, env, name });
  }

  return grants.length;
};

// One account told, as tellGrants does, with a failure logged and left
// for the next jobs run, which finds the grant still untold. -> how
// many were sent.
export const tellOneAccount = async (stores, email, options) => {
  try {
    return await tellGrants(stores, email, options);
  } catch (error) {
    log.warn({
      event: "credit.tell_failed", account: maskEmail(email),
      error: String(error && error.message),
    });

    return 0;
  }
};

// For the jobs: every account with a grant not yet told is told, so a
// send that failed at the settlement goes out on the next run, once.
// A ledger closed for its account's deletion is told nothing: the
// account is going (#1029). Nor is one a move is writing (#1044).
// -> how many were sent.
export const tellUntoldGrants = async (stores, {
  now = new Date(), mail = sendMail, env = process.env, by = "site",
} = {}) => {
  const moving = await movingHashes(stores);
  let sent = 0;

  for (const { value: ledger } of await listLatest(
    stores.customers, "credit", { by }
  )) {
    if (!ledger || !Array.isArray(ledger.entries) || ledger.movingTo
      || ledger.closing || moving.has(addressHash(ledger.email))) continue;
    if (!untold(ledger).length) continue;
    sent += await tellOneAccount(stores, ledger.email, { now, mail, env });
  }

  return sent;
};
