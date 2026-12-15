// The account page's gift card panel ([data-gift-cards], #1029): the
// add field. A card added goes into the account's credit, so the
// page's head shows the new total (account/balances-head.js draws it
// at load). (2026-12-15: the panel showed a gift card balance of its
// own.)

import { drawBalancesHead } from "../account/balances-head.js";
import { wireAdd } from "./add.js";

const start = () => {
  const panel = document.querySelector("[data-gift-cards]");

  if (!panel) return;
  wireAdd(panel, {
    // An unread total leaves the head as it was.
    added: (answer, credit) => {
      if (credit !== null) drawBalancesHead({ credit });
    },
  });
};

document.addEventListener("DOMContentLoaded", start);
