// The Place your order pane's balance boxes (#1029, step 2): one for
// each balance the signed-in customer holds, both unchecked at first.
// Nothing applies by itself: a balance comes off only while its box is
// checked, and the form's own change handler redraws the cart.

import { qs } from "./dom.js";
import {
  useCreditLabel, useGiftCardLabel,
} from "../lib/balance-words.mjs";

const BOXES = {
  credit: "[data-use-credit]",
  giftCard: "[data-use-gift-card]",
};

// One box: shown with its label while there is a balance, hidden and
// unchecked while there is none.
const drawBox = (form, key, text) => {
  const box = qs(form, BOXES[key]);

  if (!box) return;

  const row = box.closest("[data-balance]");

  row.hidden = !text;
  if (!text) box.checked = false;
  qs(row, "label").textContent = text || "";
};

// `held` is { credit, giftCard, creditExpires } in cents, from
// /api/me; `shown` is false while a paid order is being changed, which
// counts no balance.
export const drawBalances = (form, { held, shown, timeZone }) => {
  const credit = shown ? held.credit : 0;
  const giftCard = shown ? held.giftCard : 0;
  const pane = qs(form, "[data-balances]");

  if (!pane) return;
  drawBox(form, "giftCard", giftCard > 0 ? useGiftCardLabel(giftCard) : "");
  drawBox(form, "credit", credit > 0
    ? useCreditLabel(credit, held.creditExpires, timeZone) : "");
  pane.hidden = !(credit > 0 || giftCard > 0);
};

// The balances the customer chose: a box shown and checked.
export const chosenBalances = (form) => {
  const chosen = (key) => {
    const box = qs(form, BOXES[key]);

    return !!box && box.checked && !box.closest("[data-balance]").hidden;
  };

  return { credit: chosen("credit"), giftCard: chosen("giftCard") };
};
