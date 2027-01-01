// What happens around the money: the emails a paid order sends, once,
// and the refunds, from the CLI or reported by a processor's webhook.
// The taking of the money is checkout.mjs.

import { alert, mark, noteMail } from "./health.mjs";
import { now as clock } from "./clock.mjs";
import { farmEmails, sendMail } from "./mail.mjs";
import { log } from "./log.mjs";
import {
  FAILED_REFUND, amendOrder, getOrder, moneyPatch, orderByPayment,
  ordersFor, paidTotal, paymentRef, paymentsOf, refundedTotal, refundsOf,
} from "./records.mjs";
import { mailLinks, orderUrlFor } from "./site.mjs";
import { clientConfig as paypalConfig } from "./paypal.mjs";
import { clientConfig as squareConfig, dashboardUrl } from "./square.mjs";
import { deployContext } from "./store.mjs";
import { heldOf } from "./giftcard-cart.mjs";
import { farmOrderPlaced, orderConfirmed } from "./templates.mjs";
import {
  printedFor, receiptsFor, withAttachments,
} from "./giftcard-order-mail.mjs";

// A deploy preview, or `dev`, with no processor set up: payments are
// switched off there (docs/secrets.md, "Previews"). The API and the
// order page say so plainly, instead of failing on the first missing
// key and alerting the farm. Never production or staging: a missing
// key there is a real fault and stays one.
export const PAYMENTS_OFF = "Payments are switched off in previews, so " +
  "no order can be placed here. The live site takes orders.";

export const paymentsOff = (env = process.env) =>
  ["deploy-preview", "dev"].includes(deployContext(env))
  && env.SQUARE_ENV !== "fake" && env.PAYPAL_ENV !== "fake"
  && !squareConfig(env) && !paypalConfig(env) && !env.SQUARE_ACCESS_TOKEN;

// `bin/nff --no-email`: while on, no email goes to a customer, from
// any command. The send is noted on the order as suppressed (history
// `mail.suppressed.<key>`, `emails[key].suppressed`), so the jobs
// never send it later. The farm's own notices are unaffected.
let withheld = false;

export const withholdCustomerEmail = (on = true) => {
  withheld = on;
};

export const customerEmailWithheld = () => withheld;

// An email about an order placed with a closed address
// (lib/closed-address.mjs), which is recorded for the new one: it names
// only the address typed (`customer.typed`), in its text and headers.
// The request that typed it proved nothing about the new inbox.
const asTyped = (order, message) => {
  const { email, typed } = order.customer || {};

  if (!typed || !email) return message;

  const swap = (value) => (typeof value === "string"
    ? value.split(email).join(typed)
      .split(encodeURIComponent(email)).join(encodeURIComponent(typed))
    : value);

  return Object.fromEntries(Object.entries(message)
    .map(([name, value]) => [name, swap(value)]));
};

// Sends one templated email about an order and notes it on the order.
// The recipient is the customer unless `to` says otherwise. Never
// throws: a mail failure is logged and the order is left for the next
// run to retry. An email sent again for a new day passes its own
// `idempotencyKey`, so Resend never takes it for the first.
export const sendForOrder = async (stores, order, key, given, {
  mail = sendMail,
  env = process.env,
  now = clock(),
  to = order.customer.typed || order.customer.email,
  idempotencyKey = `${order.id}-${key}`,
} = {}) => {
  const message = asTyped(order, given);

  if (withheld && (to === order.customer.email
    || to === order.customer.typed)) {
    const current = await getOrder(stores, order.id) || order;

    // A send already noted keeps its time and Resend id.
    if ((current.emails || {})[key]) return current;

    return amendOrder(stores, order.id, (f) => ({
      emails: {
        ...(f.emails || {}),
        [key]: { at: now.toISOString(), suppressed: true },
      },
    }), `mail.suppressed.${key}`, now);
  }

  try {
    const sent = await mail({
      to,
      idempotencyKey,
      ...message,
    }, { env });

    // Merged into the record as it is when the write lands: two sends
    // about one order in a row would otherwise write the second note
    // over the first.
    const noted = await amendOrder(stores, order.id, (current) => ({
      emails: {
        ...(current.emails || {}),
        [key]: { at: now.toISOString(), ...sent },
      },
    }), `mail.${key}`, now);

    await noteMail(stores, true, now);

    return noted;
  } catch (error) {
    const message = String(error && error.message);

    log.error({
      event: "mail.failed", template: key, id: order.id,
      error: message, detail: error && error.detail,
    });
    await noteMail(stores, false, now, { error: message });
    await alert(stores, "mail.failed", {
      id: order.id, template: key, error: message,
    }, { env, mail, now });

    return order;
  }
};

// The farm's own notice about an order, to FARM_NOTIFICATIONS_EMAIL.
// Silent when
// nobody is listed, and recorded on the order like any other send, so
// a retry never sends it twice.
export const notifyFarm = async (stores, order, key, message, {
  mail = sendMail,
  env = process.env,
  now = clock(),
} = {}) => {
  const to = farmEmails(env);

  if (!to.length) return order;
  if (order.emails && order.emails[key]) return order;

  return sendForOrder(stores, order, key, message, { mail, env, now, to });
};

// Whether the customer was told their order is confirmed. An order
// paid through the old site's invoices (#490) noted it as
// `paymentReceived`, and that counts: a restore or replay must not
// confirm it again.
export const confirmationSent = (order) => !!(order.emails
  && (order.emails.orderConfirmed || order.emails.paymentReceived));

// "Your order is confirmed", once, when the order is paid. `again`
// sends it once more, which the `emails` table would otherwise keep
// to the first.
export const confirmOrder = async (stores, order, {
  mail = sendMail,
  env = process.env,
  now = clock(),
  again = false,
} = {}) => {
  const done = confirmationSent(order);

  if (done && !again) return order;

  const key = done ? `orderConfirmed-${now.getTime()}` : "orderConfirmed";

  // The account is said once (#114): in the first confirmation of the
  // first order paid on this email. A checkout never paid for, or a
  // sign-in without an order, does not count as one.
  const paidBefore = !done && (await ordersFor(stores, order.customer.email))
    .some((o) => o.id !== order.id && (o.status === "paid"
      || o.status === "fulfilled" || paymentsOf(o).length > 0));

  // A receipt for each gift card the order bought (#1029, step 4).
  const message = withAttachments(orderConfirmed(await withHeld(stores,
    order), {
    orderUrl: orderUrlFor(env, order.id), links: mailLinks(env),
    firstOrder: !done && !paidBefore,
  }), await receiptsFor(stores, order));

  return sendForOrder(stores, order, key, message, { mail, env, now });
};

// The order as its emails read it: each card line held by its inbox's
// count marked `held` (lib/giftcard-held.mjs). Nothing of it is
// stored.
const withHeld = async (stores, order) => {
  const held = await heldOf(stores, order);

  return held.size ? {
    ...order,
    lines: order.lines.map((l) => (held.has(l.card) ? { ...l, held: true }
      : l)),
  } : order;
};

// The emails a freshly paid order sends, each once however many times
// this runs. Paying books every way to get an order, a pickup time
// included (W11d), so the customer hears "confirmed" now; the farm
// hears once.
export const announcePaid = async (stores, id, {
  mail = sendMail,
  env = process.env,
  now = clock(),
} = {}) => {
  let order = await getOrder(stores, id);

  if (!order) return null;

  const first = paymentsOf(order)[0];

  await mark(stores, "paid", { id, via: first && first.via }, now);

  order = await confirmOrder(stores, order, { mail, env, now });

  const notice = farmOrderPlaced(await withHeld(stores, order), {
    squareUrl: dashboardUrl(order.square, env), links: mailLinks(env),
  });
  // Each printed gift card's PDF (#1029, step 4), its code made only
  // for a notice that is going out.
  const owed = farmEmails(env).length > 0
    && !(order.emails && order.emails.farmOrderPlaced);
  const printed = owed ? await printedFor(stores, order, { env, now }) : [];
  const told = await notifyFarm(stores, order, "farmOrderPlaced",
    withAttachments(notice, printed, { credential: true }),
    { mail, env, now });

  if (printed.length && !(told.emails && told.emails.farmOrderPlaced)) {
    await alertUnprinted(stores, told, { env, mail, now });
  }

  return told;
};

// A farm notice that failed with printed cards' PDFs in it: the farm
// can't pack cards it never got, so it is told which, and the command
// that sends each one again.
const alertUnprinted = (stores, order, { env, mail, now }) => {
  const [farm] = farmEmails(env);
  const cards = order.lines.filter((l) => l.giftCard
    && l.giftCard.by === "print").map((l) => l.card);

  return alert(stores, "giftcard.notice_failed", {
    id: order.id, cards: cards.join(", "),
    command: cards.map((n) => `bin/nff giftcards resend ${n} --to ${farm}`)
      .join(" and "),
  }, { env, mail, now, mute: `giftcard.notice_failed/${order.id}` });
};

// A refund, added to the order's list: who did it, how much, which
// payment it came out of (`payment`, see paymentRef), and the
// processors' ids. `total` says whether, with it, everything paid has
// gone back. Built on the record as it is now, so a refund recorded
// meanwhile (a webhook, the CLI) is kept.
export const recordRefund = async (
  stores, order, refund, source, now, { env, mail } = {},
) => {
  // The list is built on the record as the write finds it, so two
  // refunds recorded together both stay. A refund the processor
  // already gave an id that the record holds (an edit retried by its
  // key, or a webhook for a refund the CLI is recording) is recorded
  // once. What the entry lacks is merged onto it: the other
  // processor's id, so a repeat is known by either, and the source
  // when Square's webhook recorded it first, knowing only Square's
  // side of a refund the CLI or PayPal made (#783).
  const same = (r, field) => !!refund[field] && r[field] === refund[field];
  const saved = await amendOrder(stores, order.id, (current) => {
    const list = refundsOf(current);
    const at = list.findIndex((r) => same(r, "squareRefundId")
      || same(r, "paypalRefundId"));

    if (at >= 0) {
      const was = list[at];
      const merged = {
        ...was,
        squareRefundId: was.squareRefundId || refund.squareRefundId || null,
        paypalRefundId: was.paypalRefundId || refund.paypalRefundId || null,
        source: was.source === "square" ? source : was.source,
      };

      if (["squareRefundId", "paypalRefundId", "source"]
        .every((f) => merged[f] === was[f])) return null;

      return moneyPatch(current, {
        refunds: list.map((r, i) => (i === at ? merged : r)),
      });
    }

    return moneyPatch(current, {
      refunds: [...refundsOf(current), {
        at: now.toISOString(),
        source,
        amount: refund.amount,
        payment: refund.payment || paymentRef(paymentsOf(current)[0]),
        total: refundedTotal(current) + refund.amount >= paidTotal(current),
        squareRefundId: refund.squareRefundId || null,
        paypalRefundId: refund.paypalRefundId || null,
        status: refund.status || null,
        ...(refund.edit ? { edit: refund.edit } : {}),
        // Handed back by the farm itself (#181): no processor to ask.
        ...(refund.byHand ? { byHand: true } : {}),
        // A balance put back on the account's ledger: store credit
        // (#471) or gift card money (#1029).
        ...(refund.via === "credit" || refund.via === "giftcard"
          ? { via: refund.via } : {}),
      }],
    });
  }, "refund.recorded", now).catch(async (error) => {
    // The processor has the money back and the record does not say so.
    // The farm hears of it before the caller does, so nobody refunds
    // the same money again; the processor's webhook records it in the
    // end.
    await alert(stores, "refund.unrecorded", {
      id: order.id, amount: refund.amount,
      squareRefundId: refund.squareRefundId || null,
      paypalRefundId: refund.paypalRefundId || null,
      error: String(error && error.message),
    }, {
      now, env, mail,
      // One mute per refund: a second one lost is news of its own.
      mute: `refund.unrecorded-${refund.squareRefundId
        || refund.paypalRefundId || order.id}`,
    });

    throw error;
  });

  return saved || order;
};

// A refund made in the Square dashboard rather than the CLI reaches
// the record through the webhook, and so does Square's word on how a
// refund ended. One that FAILED or was REJECTED returned nothing: the
// CLI's record of it is marked so (it no longer counts as refunded),
// and the farm is alerted, since the customer is still owed (#215).
// -> { handled, id }.
export const applyRefundEvent = async (stores, event, {
  now = clock(),
  env = process.env,
  mail = sendMail,
} = {}) => {
  const refund = event && event.data && event.data.object
    && event.data.object.refund;

  if (!refund || !refund.payment_id) {
    return { handled: false, reason: "no refund" };
  }

  const failed = FAILED_REFUND.includes(refund.status);

  if (refund.status !== "COMPLETED" && !failed) {
    return { handled: false, reason: `refund ${refund.status}` };
  }

  const order = await orderByPayment(stores, refund.payment_id);
  const refunds = refundsOf(order);
  const known = refunds.findIndex((r) => r.squareRefundId === refund.id);

  // A Venmo refund's Square refund only keeps Square's books; PayPal
  // says whether the customer got the money (lib/settle.mjs).
  if (known >= 0 && refunds[known].paypalRefundId) {
    return { handled: true, id: order.id, repeat: true };
  }

  const changed = known < 0 || refunds[known].status !== refund.status;

  if (failed && changed) {
    await alert(stores, "refund.failed", {
      id: order ? order.id : null,
      squareRefundId: refund.id,
      squarePaymentId: refund.payment_id,
      amount: refund.amount_money ? refund.amount_money.amount : 0,
      status: refund.status,
      reason: refund.reason || null,
    }, { env, mail, now });
  }

  if (!order) return { handled: false, reason: "unknown payment" };

  const from = paymentsOf(order)
    .find((x) => x.squarePaymentId === refund.payment_id);

  // An unknown refund on a Venmo payment's Square copy is the copy
  // PayPal's handler or the CLI is making of a PayPal refund, landed
  // before their write. It moved no money: PayPal's handler records
  // the refund, with both ids, so it is never counted twice (#783).
  if (known < 0 && from && from.paypalCaptureId) {
    return { handled: true, id: order.id, repeat: true, reason: "paypal" };
  }

  if (known >= 0) {
    // A refund the CLI made is recorded PENDING; Square's word on how
    // it ended is the one change worth noting.
    if (changed) {
      await amendOrder(stores, order.id, (fresh) => moneyPatch(fresh, {
        refunds: refundsOf(fresh).map((r) => (r.squareRefundId === refund.id
          ? { ...r, status: refund.status }
          : r)),
      }), failed ? "refund.failed" : "refund.completed", now);
    }

    return { handled: true, id: order.id, repeat: true };
  }

  // A refund made elsewhere that failed moved no money: the alert is
  // all there is to it.
  if (failed) return { handled: true, id: order.id, failed: true };

  await recordRefund(stores, order, {
    amount: refund.amount_money ? refund.amount_money.amount : 0,
    payment: paymentRef(from),
    squareRefundId: refund.id,
    status: refund.status,
  }, "square", now);

  return { handled: true, id: order.id };
};
