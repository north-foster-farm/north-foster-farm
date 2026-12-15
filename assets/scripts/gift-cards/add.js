// The gift card add field (#1029, layouts/partials/gift-card-add.html),
// on the account page and the redeem page alike: the code goes to
// /api/gift-cards/redeem and the answer shows under the field. The
// server words every refusal; the wording here is the copy deck's
// draft for James (D).

import { dollars } from "../order/lib/totals.mjs";
import { forget } from "../session/session.js";
import { api } from "../utils/api.js";
import { isBusy, whileBusy } from "../utils/busy-button.js";

const FAILED = "We couldn't add the card just now. Please try again.";

const answerOf = ({ status, number, amount, giftCard }) =>
  (status === "added" ? `We added ${dollars(amount)} from gift card No. ${
    number}. Your gift card balance is now ${dollars(giftCard)}.`
    : "This gift card is already on your account.");

// Wires the field inside `root`. `added(answer)` runs after a card is
// added or found already added, with the server's answer.
export const wireAdd = (root, { added = () => {} } = {}) => {
  const form = root.querySelector("[data-gift-form]");
  const field = root.querySelector("[data-gift-code]");
  const button = root.querySelector("[data-gift-add]");
  const error = root.querySelector("[data-gift-error]");
  const result = root.querySelector("[data-gift-result]");

  if (!form || !field || !button) return null;

  const fail = (message) => {
    field.classList.add("is-invalid");
    error.textContent = message;
    field.focus();
  };

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isBusy(button)) return;
    field.classList.remove("is-invalid");
    error.textContent = "";
    result.hidden = true;

    const { ok, data } = await whileBusy(button, api("/api/gift-cards/redeem", {
      method: "POST", body: { code: field.value.trim() },
    }));

    if (!ok) {
      fail((data && data.errors && data.errors.code) || FAILED);

      return;
    }
    forget();
    field.value = "";
    result.textContent = answerOf(data);
    result.hidden = false;
    added(data);
  });
  // Disabled in the markup until now, so an early press can't post the
  // form natively and put the code in the address bar.
  button.disabled = false;

  return { field };
};
