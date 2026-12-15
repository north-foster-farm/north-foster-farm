// The back office's gift card ops (#1029), spread into lib/e2e.mjs's
// OPS, shaped as passIssue and passDelete are, for the staging suite
// (e2e/giftcards-cards.spec.mjs).

import {
  cardKey, codeKey, getCard, issueCard, openKey, shownCode,
} from "./giftcard-records.mjs";

const BUYER = { name: "End To End", email: "e2e-giftcards@example.com" };

export const giftCardOps = {
  // An active card of `amount` cents, as `bin/nff giftcards issue
  // --no-send` enters one, with the suite as its buyer. -> { number,
  // code }, the plain code as a customer sees it.
  giftCardIssue: async (stores, { amount }) => {
    const { card, code } = await issueCard(stores, {
      amount: Number(amount), buyer: BUYER, origin: "farm", actor: "e2e",
    });

    return { number: card.number, code: shownCode(code) };
  },
  // The spec's card and its code record, used or not, gone when the
  // run is done.
  giftCardDelete: async (stores, { number }) => {
    if (!number) throw new Error("number is required.");

    const card = await getCard(stores, String(number));

    if (card && card.codeHash) {
      await stores.orders.delete(codeKey(card.codeHash));
    }
    if (card) {
      await stores.orders.delete(openKey(card.number));
      await stores.orders.delete(cardKey(card.number));
    }

    return { removed: true };
  },
};
