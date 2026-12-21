// The email that tells an account about its new perks (#1099), once
// per run of changes. Adding a perk opens the account's notice,
// `customer.perkNotice` = { since, changedAt }: the first change not
// yet told and the latest (lib/perks.mjs). The jobs send it once
// PERK_WAIT has passed since the latest change, so several changes
// inside the wait make one email, and `bin/nff perks add --now` sends
// it at once. The email lists the perks added since `since` that
// still apply or are still to come, so a perk removed before it goes
// is left out, and a notice with nothing left to say closes unsent.
// A perk granted before #1099 opened no notice and is never told.
// Under `bin/nff --no-email` (lib/payments.mjs) a grant is marked
// `quiet`: it opens no notice, no later email names it, and nothing is
// sent at once.

import {
  PERKS, perksOf,
} from "../../../assets/scripts/order/lib/perks.mjs";
import { today } from "../../../assets/scripts/order/lib/zoned.mjs";
import { addressHash } from "./address-key.mjs";
import { log } from "./log.mjs";
import { sendMail } from "./mail.mjs";
import { maskEmail } from "./mask.mjs";
import { customerEmailWithheld } from "./payments.mjs";
import { perkAdded } from "./perk-mail.mjs";
import { allCustomers, getCustomer, saveCustomer } from "./records.mjs";
import { mailLinks } from "./site.mjs";
import terms from "./terms.mjs";

// How long after an account's latest perk change its email goes
// (James, 2026-12-17).
export const PERK_WAIT = 30 * 60_000;

// What a grant made now adds to its perk: `quiet` under --no-email.
export const grantMark = () => (customerEmailWithheld()
  ? { quiet: true } : {});

const noticeOf = (customer) => (customer && customer.perkNotice
  && customer.perkNotice.since ? customer.perkNotice : null);

// The record's fields once a perk change is made at `change`:
// { perkNotice } with the first untold change kept and the latest
// moved, or nothing at all, so a record with no notice keeps its
// shape. `open` says the change is one to tell, so a removal alone
// opens nothing.
export const noticeAfter = (customer, change, { open = true } = {}) => {
  const notice = noticeOf(customer);
  const at = change.toISOString();

  if (notice) return { perkNotice: { since: notice.since, changedAt: at } };

  return open ? { perkNotice: { since: at, changedAt: at } } : {};
};

const isDue = (notice, now) =>
  now.getTime() - Date.parse(notice.changedAt) >= PERK_WAIT;

// A perk the email names: added since the notice opened, not quiet,
// not removed, and not past its last day.
const isNew = (perk, notice, day) => !!PERKS[perk.type] && !perk.removedAt
  && !perk.quiet && String(perk.setAt) >= notice.since
  && (!perk.end || perk.end >= day);

const newPerks = (customer, notice, now) => {
  const day = today(now, terms.timeZone);

  return perksOf(customer).filter((perk) => isNew(perk, notice, day));
};

// The notice left once `told` is closed: none, or, for a change made
// while the email went, one of its own from just after the one told.
const leftAfter = (notice, told) => {
  if (notice.changedAt === told.changedAt) return null;

  const since = new Date(Date.parse(told.changedAt) + 1).toISOString();

  return { since, changedAt: notice.changedAt };
};

// Closes the notice told at `told`, and logs the write (#497): who
// acted, the address masked, whether the email went, and the notice
// before and after.
const close = async (stores, email, { told, by, emailed }) => {
  const fresh = await getCustomer(stores, email);
  const notice = noticeOf(fresh);

  if (!notice) return;

  const rest = { ...fresh };
  const after = leftAfter(notice, told);

  delete rest.perkNotice;
  await saveCustomer(stores, { ...rest, ...(after && { perkNotice: after }) });
  log.info({
    event: "perk.notice_closed", by, account: maskEmail(email), emailed,
    before: notice, after,
  });
};

const send = async (customer, perks, { notice, mail, env, stores, now }) => {
  await mail({
    to: customer.email,
    ...perkAdded(perks, {
      name: customer, links: mailLinks(env), day: today(now, terms.timeZone),
    }),
    idempotencyKey: `perk-added/${addressHash(customer.email)}/${
      notice.changedAt}`,
  }, { env, stores });
  log.info({
    event: "perk.told", account: maskEmail(customer.email),
    types: perks.map((perk) => perk.type), since: notice.since,
    changedAt: notice.changedAt,
  });
};

// Tells the account its new perks if its notice is due, or at once
// with `force`, and closes the notice. Under --no-email nothing goes
// and the notice stays for the jobs. -> how many emails went, 0 or 1.
export const tellPerks = async (stores, email, {
  now = new Date(), mail = sendMail, env = process.env, force = false,
  by = "cli",
} = {}) => {
  const customer = await getCustomer(stores, email);
  const notice = noticeOf(customer);

  if (!notice || customerEmailWithheld()) return 0;
  if (!(force || isDue(notice, now))) return 0;

  const perks = newPerks(customer, notice, now);
  const emailed = perks.length > 0;

  if (emailed) {
    await send(customer, perks, { notice, mail, env, stores, now });
  }
  await close(stores, customer.email, { told: notice, by, emailed });

  return emailed ? 1 : 0;
};

// One account told, as tellPerks does, with a failure logged and left
// open for the next jobs run. -> how many emails went.
const tellOneAccount = async (stores, email, options) => {
  try {
    return await tellPerks(stores, email, options);
  } catch (error) {
    log.warn({
      event: "perk.tell_failed", account: maskEmail(email),
      error: String(error && error.message),
    });

    return 0;
  }
};

// For the jobs: every account whose notice is due is told, once.
// -> how many emails went.
export const tellDuePerks = async (stores, {
  now = new Date(), mail = sendMail, env = process.env, by = "site",
} = {}) => {
  let sent = 0;

  for (const customer of await allCustomers(stores, { by })) {
    const notice = noticeOf(customer);

    if (!notice || !isDue(notice, now)) continue;
    sent += await tellOneAccount(stores, customer.email, {
      now, mail, env, by,
    });
  }

  return sent;
};
