// A customer changes their own email (#240). The account page asks
// for a link to the new address; only following it moves the account,
// so until then nothing changes and the old address still signs in.
// The move is the CLI's `customers rename` (admin.renameCustomer), the
// rename job (lib/rename-job.mjs): the record, every order, support
// messages, farm-news and unsubscribe links, the ledger of credit and
// gift card money, the Resend contact and the Square customer. It
// ends the old address's sessions and voids its waiting links, and
// the job tells the old address. A change cut short is finished by
// the customer's next link, the farm's rerun or the jobs.

import {
  fieldError,
} from "../../../assets/scripts/utils/field-errors.mjs";
import { renameCustomer } from "./admin.mjs";
import { authRecordsFor, deleteAuth } from "./auth-records.mjs";
import {
  LINK_WINDOW, LINKS_PER_WINDOW, hit, normalizeEmail, requestLink,
  validEmail,
} from "./auth.mjs";
import { real } from "./clock.mjs";
import { sha256 } from "./gate.mjs";
import { log } from "./log.mjs";
import { sendMail } from "./mail.mjs";
import { maskEmail, maskText } from "./mask.mjs";
import { closedBy } from "./closed-address.mjs";
import { getCustomer } from "./records.mjs";
import { renameUnder } from "./rename-job.mjs";

// Where the account page opens once the move is made.
export const CHANGED_NEXT = "/account/?email=changed#settings";

const refuse = (email) => ({
  ok: false, status: 422, errors: { email },
});

// "[contact us]" becomes a link to the support address on the page.
export const TAKEN = "That email address already exists. For " +
  "additional support, [contact us].";

const TOO_MANY = refuse("We've sent you as many links as we can for " +
  "now. Try again later.");

// Voids any change token still waiting for `from` (a stale one from an
// earlier request, or one made moot by the move it's about to send),
// so at most one can ever be followed. Only `from`'s own links are
// read, from its index (#508).
export const voidChangeTokens = async (stores, from) => {
  const links = await authRecordsFor(stores, from, { prefixes: ["token/"] });

  for (const { key, value } of links) {
    if (value.changeFrom && normalizeEmail(value.changeFrom) === from) {
      await deleteAuth(stores, key, value);
    }
  }
};

// POST /api/account/email { email }, from a live session. James's
// approved wording; the customer sees these on the Settings tab.
export const requestEmailChange = async (stores, customer, email, {
  now = new Date(), env = process.env, mail = sendMail, ip = "",
} = {}) => {
  const from = normalizeEmail(customer.email);
  const to = normalizeEmail(email);

  if (!validEmail(to)) {
    return refuse(fieldError("email", email));
  }
  if (to === from) return refuse("That's already your email address.");

  // The limits come before the lookup, so asking whether an address
  // has an account is counted, and can't be done without limit. The
  // IP is kept hashed, as the staging gate keeps it. Real time: a
  // tester's clock must not reopen the limit.
  const at = real(now).getTime();
  const limits = { windowMs: LINK_WINDOW, max: LINKS_PER_WINDOW };

  if ((await hit(stores, `change-rate/${from}`, at, limits)).limited) {
    return TOO_MANY;
  }
  if (ip && (await hit(stores, `change-ip/${await sha256(ip)}`, at,
    limits)).limited) {
    return TOO_MANY;
  }
  // A record at the new address that this account's unfinished
  // rename wrote is the account's own: the new link goes, and
  // following it finishes the rename.
  // A closed address (lib/closed-address.mjs) is taken too.
  if ((await getCustomer(stores, to) || await closedBy(stores, to))
    && !await renameUnder(stores, from, to)) {
    return refuse(TAKEN);
  }

  await voidChangeTokens(stores, from);

  const sent = await requestLink(stores, { email: to, next: CHANGED_NEXT }, {
    now, env, mail, changeFrom: from,
  });

  if (!sent.ok) return TOO_MANY;

  return { ok: true, email: to };
};

// The followed link: { email, changeFrom } from verifyToken. -> { ok:
// true, email } once moved, or { ok: false, reason } for the sign-in
// page: "change-taken" when the new address has an account of its
// own by now, "change-failed" for anything else, a change cut short
// or busy in another run included, which the jobs finish (the page's
// words for that wait on choice I, docs/resumable-jobs.md).
// `session` is the id of the session the verify request carried: the
// one that followed the link, which moves to the new address with the
// account (criterion 24).
export const finishEmailChange = async (stores, { email, changeFrom }, {
  now = new Date(), env = process.env, mail = sendMail, square, news,
  fetchImpl, session = null,
} = {}) => {
  let report;

  try {
    report = await renameCustomer(stores, changeFrom, email, {
      apply: true, by: "customer", env, now, runner: "request",
      notify: true, mail, session,
      ...(square ? { square } : {}),
      ...(news ? { news } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  } catch (error) {
    const [oldExists, newExists] = await Promise.all([
      getCustomer(stores, changeFrom).then(Boolean),
      getCustomer(stores, email).then(Boolean),
    ]);

    log.warn({
      event: "email.change_refused", reason: maskText(error.message),
      from: maskEmail(changeFrom), to: maskEmail(email), oldExists,
      newExists,
    });

    return {
      ok: false,
      reason: /already has an account/.test(error.message)
        ? "change-taken"
        : "change-failed",
    };
  }

  // The site's records moved; Square or Resend may not have. The
  // farm finishes those by hand, from the log.
  const missed = ["resend", "square"].filter((k) =>
    typeof report[k] === "string" && report[k].startsWith("not reached"));

  log.info({ event: "email.changed", orders: report.orders.length });
  if (missed.length) {
    log.warn({
      event: "email.change_partial", missed,
      detail: missed.map((k) => maskText(report[k])),
    });
  }

  return { ok: true, email: report.to };
};
