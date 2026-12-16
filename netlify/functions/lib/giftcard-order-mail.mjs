// What a card bought in the cart adds to its order's own emails
// (#1029, step 4; docs/gift-cards.md, "What goes out"): the buyer's
// confirmation carries a numbered receipt for each card, and the
// farm's order notice the PDF of each printed card, to print and pack
// with the order.

import { cardLines, saleOf } from "./giftcard-cart.mjs";
import { getCard, reissueCode } from "./giftcard-records.mjs";
import { receiptAttachment } from "./giftcard-receipt.mjs";
import { cardAttachment } from "./giftcard-emails.mjs";
import { log } from "./log.mjs";
import { mailLinks } from "./site.mjs";

// One receipt for each card the order bought, paid as the order was:
// a card sent anonymously keeps nothing of the buyer's payment, and
// the buyer's receipt reads as any other. -> attachments
export const receiptsFor = async (stores, order) => {
  const cards = await Promise.all(cardLines(order)
    .map((line) => getCard(stores, line.card)));
  const { payment } = saleOf(order);

  return cards.filter(Boolean)
    .map((card) => receiptAttachment({ ...card, payment }));
};

// The PDF of each printed card, with a code made for it now: the
// farm's notice is the one email that carries it, so the code exists
// only there. -> attachments
export const printedFor = async (stores, order, { env, now }) => {
  const out = [];
  const links = mailLinks(env);

  for (const line of cardLines(order)) {
    const card = line.giftCard.by === "print"
      && await getCard(stores, line.card);

    if (card && card.status === "active") {
      const fresh = await reissueCode(stores, line.card, { now });

      log.info({
        event: "giftcard.code", by: "site", card: line.card, id: order.id,
        before: { codes: card.codes }, after: { codes: fresh.card.codes },
      });
      out.push(cardAttachment(fresh.card, fresh.code, links));
    }
  }

  return out;
};

// `message` with `attachments` added, and marked a credential when
// they carry a code. -> the message
export const withAttachments = (message, attachments, {
  credential = false,
} = {}) => (attachments.length
  ? { ...message, attachments, ...(credential ? { credential: true } : {}) }
  : message);
