// Sending a gift card's emails (#1029): the card to its recipient, a
// new code for a lost card, and the note to an account a card was
// added to. A message that carries a code goes with the card's PDF
// and is marked a credential, so the staging toolbar shows it to its
// own session only. Each send is noted on the card (`delivery`,
// `emails`), never what it said.

import { GIFT_CARD, creditBalance } from "./credit.mjs";
import {
  giftCard, giftCardAdded, giftCardBalance, giftCardKept, giftCardReissued,
} from "./giftcard-mail.mjs";
import { cardPdf } from "./giftcard-pdf.mjs";
import {
  deliveryDue, deliveryOwed, openCards, reissueCode, swapCard,
} from "./giftcard-records.mjs";
import { log } from "./log.mjs";
import { sendMail } from "./mail.mjs";
import { maskEmail } from "./mask.mjs";
import { getCustomer } from "./records.mjs";
import { scrubSent } from "./giftcard-scrub.mjs";
import { mailLinks } from "./site.mjs";

const attachment = (card, code, links) => ({
  filename: `Gift card ${card.number}.pdf`, contentType: "application/pdf",
  content: cardPdf(card, code, { site: links.site }).toString("base64"),
});

// Where a card's own email goes: its recipient, else its buyer.
export const addressOf = (card) =>
  (card.recipient && card.recipient.email)
  || (card.buyer && card.buyer.email) || "";

// The card and its code to `to`, as `letter` words it; the send noted
// on the card under `kind`. -> the card as noted.
const sendWith = async (stores, card, code, {
  to, letter, kind, env, mail, now,
}) => {
  const links = mailLinks(env);

  await mail({
    to, credential: true,
    idempotencyKey: `giftcard-${card.number}-${kind}-${card.codes}`,
    ...letter(links), attachments: [attachment(card, code, links)],
  }, { env });

  return (await swapCard(stores, card.number, (stored) => ({
    ...stored,
    delivery: kind === "giftCard" ? {
      sentAt: now.toISOString(),
      n: ((stored.delivery && stored.delivery.n) || 0) + 1,
    } : stored.delivery,
    emails: { ...stored.emails, [kind]: now.toISOString() },
  }))) || card;
};

// A1: the card to its recipient, with the code just made for it.
export const sendCard = (stores, card, code, {
  env = process.env, mail = sendMail, now = new Date(),
} = {}) => (addressOf(card) ? sendWith(stores, card, code, {
  to: addressOf(card), kind: "giftCard", env, mail, now,
  letter: (links) => giftCard(card, code, { links }),
}) : Promise.reject(new Error(`Gift card ${card.number} has no address ` +
  "to send it to. Nothing was sent.")));

// A3: a lost card's new code, to `to` or the card's own address.
// -> the card.
export const sendNewCode = (stores, card, code, {
  to = "", name = "", env = process.env, mail = sendMail, now = new Date(),
} = {}) => sendWith(stores, card, code, {
  to: to || addressOf(card), kind: "resent", env, mail, now,
  letter: (links) => giftCardReissued(card, code, { links, name }),
});

// A4: a deleted account's gift card balance on its new cards, `made`
// [{ card, code }], all in one email to `to` with a PDF for each, then
// each card noted `reissued`.
export const sendBalance = async (stores, made, {
  to, name = "", credit = 0, env = process.env, mail = sendMail,
  now = new Date(),
}) => {
  const links = mailLinks(env);
  const [first] = made;

  await mail({
    to, credential: true,
    idempotencyKey: `giftcard-${first.card.number}-reissued-${
      made.map(({ card }) => card.codes).join("-")}`,
    ...giftCardBalance(made, { links, name, credit }),
    attachments: made.map(({ card, code }) => attachment(card, code, links)),
  }, { env });
  for (const { card } of made) {
    await swapCard(stores, card.number, (stored) => ({
      ...stored, emails: { ...stored.emails, reissued: now.toISOString() },
    }));
  }
};

// A4's dropped form: the cards a deletion made, `made` [{ card, code
// }], sent with the account kept (lib/giftcard-reissue.mjs
// dropDeletion). The cards stay as they are.
export const sendKept = async (made, {
  to, name = "", env = process.env, mail = sendMail, wait = "open",
}) => {
  const links = mailLinks(env);

  await mail({
    to, credential: true,
    idempotencyKey: `giftcard-${made[0].card.number}-kept-${
      made.map(({ card }) => card.codes).join("-")}`,
    ...giftCardKept(made, { links, name, wait }),
    attachments: made.map(({ card, code }) => attachment(card, code, links)),
  }, { env });
};

// A2: an account's note that a card was added, with its new credit,
// both kinds together (2026-12-15: the gift card money alone). A
// failure is logged and swallowed: the card is added all the same.
export const tellAdded = async (stores, email, { number, amount }, {
  env = process.env, mail = sendMail, now = new Date(),
} = {}) => {
  try {
    const customer = await getCustomer(stores, email);
    const balance = await creditBalance(stores, email, now)
      + await creditBalance(stores, email, now, GIFT_CARD);

    await mail({
      to: email, idempotencyKey: `giftcard-${number}-added`,
      ...giftCardAdded({
        name: (customer && customer.name) || "", amount, number, balance,
      }, {
        links: mailLinks(env),
      }),
    }, { env });
  } catch (error) {
    log.warn({
      event: "giftcard.added_mail_failed", card: number,
      account: maskEmail(email), error: String(error && error.message),
    });
  }
};

// Every emailed card whose send day has come, sent with a code made
// now, for the jobs: the code exists only in the email. A card with no
// address to send to is never marked sent: it is logged as an error,
// for the farm, and stays owed. One for an address deleted meanwhile
// is scrubbed once it has gone. -> the numbers sent.
export const deliverDue = async (stores, {
  env = process.env, mail = sendMail, now = new Date(),
} = {}) => {
  const sent = [];

  for (const { key, number, card } of await openCards(stores)) {

    if (!deliveryDue(card, now)) continue;
    if (!addressOf(card)) {
      log.error({
        event: "giftcard.send_failed", card: number,
        error: "The card has no address to send it to.",
      });
      continue;
    }

    const fresh = await reissueCode(stores, number, { now });
    const done = await sendCard(stores, fresh.card, fresh.code, {
      env, mail, now,
    });

    await scrubSent(stores, number, { now });
    if (!deliveryOwed(done) && !(done.claimed && !done.claimed.grantedAt)) {
      await stores.orders.delete(key);
    }
    log.info({
      event: "giftcard.sent", card: number, on: card.deliverOn,
      target: maskEmail(addressOf(card)),
    });
    sent.push(number);
  }

  return sent;
};
