// The redeem page, /gift-cards/redeem/ (#1029). A card's link carries
// its code after the #, which no server sees. The code is kept in this
// tab (sessionStorage), so a visitor who signs in comes back to it, and
// the # is dropped from the address bar. The card shows at once from
// the balance endpoint. Signed in, the add field takes it. Signed out,
// the sign-in form (scripts/login/main.js) sends a link back here.

import "../login/main.js";
import { dollars } from "../order/lib/totals.mjs";
import { me } from "../session/session.js";
import { api } from "../utils/api.js";
import { isBusy, whileBusy } from "../utils/busy-button.js";
import { wireAdd } from "./add.js";

const KEY = "nff-gift-code";

const stored = () => {
  try {
    return sessionStorage.getItem(KEY) || "";
  } catch {
    return "";
  }
};

const keep = (code) => {
  try {
    if (code) sessionStorage.setItem(KEY, code);
    else sessionStorage.removeItem(KEY);
  } catch {
    // The code stays on the page all the same.
  }
};

// The code from the link, once, or the one this tab kept.
const codeOf = () => {
  const fromLink = decodeURIComponent(location.hash.slice(1)).trim();

  if (fromLink) {
    keep(fromLink);
    history.replaceState(null, "", location.pathname + location.search);
  }

  return fromLink || stored();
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

// The balance check: a code typed in, its answer under it.
const wireCheck = (page) => {
  const form = page.querySelector("[data-gift-check-form]");
  const field = form.querySelector("[data-gift-check-code]");
  const button = form.querySelector("[data-gift-check-submit]");
  const error = form.querySelector("[data-gift-check-error]");
  const result = page.querySelector("[data-gift-check-result]");

  form.addEventListener("submit", async (e) => {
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
  });
  button.disabled = false;
};

const start = async () => {
  const page = document.querySelector("[data-gift-check]")
    && document.querySelector(".gift-cards");

  if (!page) return;

  const code = codeOf();

  wireCheck(page);
  if (code) {
    balanceOf(code).then(({ ok, data }) => {
      if (ok && data) showCard(page, data);
    });
  }

  const who = await me();

  if (!who.signedIn) {
    page.querySelector("[data-gift-signed-out]").hidden = !code;

    return;
  }

  const signedIn = page.querySelector("[data-gift-signed-in]");
  const wired = wireAdd(signedIn, {
    added: () => {
      keep("");
      page.querySelector("[data-gift-order]").hidden = false;
    },
  });

  if (wired && code) wired.field.value = code;
  signedIn.hidden = false;
};

document.addEventListener("DOMContentLoaded", start);
