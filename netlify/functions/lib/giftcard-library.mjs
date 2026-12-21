// The gift card emails in the staging library (#1029, lib/library.mjs),
// each on a sample card. The sample code is made up and opens nothing.

import {
  giftCard, giftCardAdded, giftCardBalance, giftCardKept, giftCardReissued,
} from "./giftcard-mail.mjs";

const CODE = "SAMP-RXYZ-CARD-2345";

const sample = (over = {}) => ({
  number: "2026-002", amount: 5000, status: "active", spent: [],
  claimed: null, voided: null,
  buyer: { name: "Bea Buyer", email: "bea@example.com" },
  recipient: { name: "Pat Example", email: "pat@example.com" },
  message: "Happy holidays! Get yourself some of those eggs.",
  ...over,
});

// The account an email to an account greets, as the senders pass it:
// the customer's record, greeted by its stored first name (#1105, A2).
const ACCOUNT = {
  firstName: "Pat", lastName: "Example", name: "Pat Example",
  email: "pat@example.com",
};

const C = "customer";

export const giftCardEntries = [
  {
    id: "gift-card", name: "Gift card",
    when: "To the recipient on the card's send day, with its code and " +
      "its PDF", audience: C, tags: ["gift card", "draft"],
    build: (links) => giftCard(sample(), CODE, { links }),
  },
  {
    id: "gift-card-added", name: "Gift card added",
    when: "To the account a gift card was added to", audience: C,
    tags: ["gift card", "draft"],
    build: (links) => giftCardAdded({
      name: ACCOUNT, amount: 5000, number: "2026-002", balance: 8000,
    }, { links }),
  },
  {
    id: "gift-card-reissued", name: "Gift card: a new code",
    when: "The farm replaces a lost card's code (giftcards resend)",
    audience: C, tags: ["gift card", "draft"],
    build: (links) => giftCardReissued(sample({ amount: 3500 }), CODE, {
      links,
    }),
  },
  {
    id: "gift-card-account-deleted", name: "Gift card: account deleted",
    when: "An account with a gift card balance is deleted: the balance " +
      "goes on a new card", audience: C, tags: ["gift card", "draft"],
    build: (links) => giftCardBalance([{
      card: sample({
        number: "2026-031", amount: 4250, buyer: null, recipient: null,
        message: "",
      }),
      code: CODE,
    }], { links, name: ACCOUNT, credit: 1500 }),
  },
  {
    id: "gift-card-deletion-dropped", name: "Gift card: deletion dropped",
    when: "A deletion that stopped is refused when the jobs finish it (an " +
      "order in progress): its cards go to the account it kept",
    audience: C, tags: ["gift card", "draft"],
    build: (links) => giftCardKept([{
      card: sample({
        number: "2026-031", amount: 4250, buyer: null, recipient: null,
        message: "",
      }),
      code: CODE,
    }], { links, name: ACCOUNT }),
  },
];
