// The redeem page, /gift-cards/redeem/ (#1029). A card's link carries
// its code after the #, which no server sees. The code is kept in this
// browser for a sign-in link's lifetime (kept.mjs, #1095), so a
// visitor who signs in comes back to it, even in a new tab, and the #
// is dropped from the address bar. The card shows at once from the
// balance endpoint. Signed in, the add field takes it. Signed out, the
// sign-in form (scripts/login/main.js) sends a link back here.

import "../login/main.js";
import { dollars } from "../order/lib/totals.mjs";
import { me } from "../session/session.js";
import { api } from "../utils/api.js";
import { isBusy, whileBusy } from "../utils/busy-button.js";
import { wireAdd } from "./add.js";
import { keepCode, keptCode } from "./kept.mjs";

// The hold's terms: this browser's localStorage, now, and the sign-in
// link's lifetime, which the page carries (layouts/gift-cards).
const hold = (page) => ({
  storage: () => window.localStorage,
  now: Date.now(),
  minutes: Number(page.dataset.giftKeepMinutes),
});

const keep = (page, code) => keepCode(hold(page), code);

// The code from the link, once, or the one this browser kept.
const codeOf = (page) => {
  const fromLink = decodeURIComponent(location.hash.slice(1)).trim();

  if (fromLink) {
    keep(page, fromLink);
    history.replaceState(null, "", location.pathname + location.search);
  }

  return fromLink || keptCode(hold(page));
};

// Asking for a sign-in link starts the link's lifetime, so the code is
// kept again for as long.
const keepWhileSigningIn = (page, code) => {
  const form = page.querySelector("#login-form");

  if (form) form.addEventListener("submit", () => keep(page, code));
};

const balanceOf = (code) => api("/api/gift-cards/balance", {
  method: "POST", body: { code },
});

const showCard = (page, { number, balance }) => {
  page.querySelector("[data-gift-card-number]").textContent = number;
  page.querySelector("[data-gift-card-balance]").textContent =
    dollars(balance);
  page.querySelector("[data-gift-card]").hidden = false;
};

// The balance check's answer to one submit: the card's balance under
// the field, or why it couldn't be checked.
const checkBalance = ({ field, button, error, result }) => async (e) => {
  e.preventDefault();
  if (isBusy(button)) return;
  error.textContent = "";
  result.hidden = true;

  const { ok, data } = await whileBusy(button,
    balanceOf(field.value.trim()));

  if (!ok) {
    error.textContent = (data && data.errors && data.errors.code)
      || "We couldn't check the card just now. Please try again.";

    return;
  }
  result.textContent = `Gift card No. ${data.number} has ${
    dollars(data.balance)} on it.`;
  result.hidden = false;
};

// The balance check: a code typed in, its answer under it.
const wireCheck = (page) => {
  const form = page.querySelector("[data-gift-check-form]");
  const button = form.querySelector("[data-gift-check-submit]");

  form.addEventListener("submit", checkBalance({
    field: form.querySelector("[data-gift-check-code]"),
    button,
    error: form.querySelector("[data-gift-check-error]"),
    result: page.querySelector("[data-gift-check-result]"),
  }));
  button.disabled = false;
};

// Signed out: the sign-in prompt shows only with a card to add.
const showSignedOut = (page, code) => {
  page.querySelector("[data-gift-signed-out]").hidden = !code;
  if (code) keepWhileSigningIn(page, code);
};

// Signed in: the add field takes the code, and adding the card drops
// the hold.
const wireSignedIn = (page, code) => {
  const signedIn = page.querySelector("[data-gift-signed-in]");
  const wired = wireAdd(signedIn, {
    added: () => {
      keep(page, "");
      page.querySelector("[data-gift-order]").hidden = false;
    },
  });

  if (wired && code) wired.field.value = code;
  signedIn.hidden = false;
};

const start = async () => {
  const page = document.querySelector("[data-gift-check]")
    && document.querySelector(".gift-cards");

  if (!page) return;

  const code = codeOf(page);

  wireCheck(page);
  if (code) {
    balanceOf(code).then(({ ok, data }) => {
      if (ok && data) showCard(page, data);
    });
  }

  const who = await me();

  if (who.signedIn) wireSignedIn(page, code);
  else showSignedOut(page, code);
};

document.addEventListener("DOMContentLoaded", start);
