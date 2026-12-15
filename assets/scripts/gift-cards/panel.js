// The account page's gift card panel ([data-gift-cards], #1029): the
// add field and the account's gift card balance, shown once there is
// one and updated when a card is added, in the page's head too
// (account/balances-head.js draws it at load).

import { giftCardHead } from "../order/lib/balance-words.mjs";
import { dollars } from "../order/lib/totals.mjs";
import { me } from "../session/session.js";
import { wireAdd } from "./add.js";

// The head's gift card line and its no-expiry line, as
// balances-head.js draws them.
const head = (cents) => {
  const out = document.getElementById("account-gift-card");

  if (!out) return;
  out.hidden = !(cents > 0);
  out.textContent = cents > 0 ? giftCardHead(cents) : "";
  document.getElementById("account-gift-card-note").hidden = out.hidden;
};

const show = (panel, cents) => {
  const line = panel.querySelector("[data-gift-balance-line]");

  panel.querySelector("[data-gift-card-balance]").textContent =
    dollars(cents);
  line.hidden = !(cents > 0);
  head(cents);
};

const start = async () => {
  const panel = document.querySelector("[data-gift-cards]");

  if (!panel) return;

  let added = false;

  wireAdd(panel, {
    added: (answer) => {
      added = true;
      show(panel, answer.giftCard || 0);
    },
  });

  const who = await me();

  // An answer from before a card was added is stale.
  if (who.signedIn && !added) show(panel, Number(who.giftCard) || 0);
};

document.addEventListener("DOMContentLoaded", start);
