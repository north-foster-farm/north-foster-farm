// The sign-in page: one email field, one request, then "check your
// email". A ?error= from a bad or used link explains itself here.

import { Draft } from "../order/draft.js";
import { carryOf } from "../order/lib/cart-sync.mjs";
import { api } from "../utils/api.js";
import { isBusy, whileBusy } from "../utils/busy-button.js";
import { say } from "../utils/contact-link.js";
import { looksLikeEmail } from "../utils/email.js";
import { fieldError } from "../utils/field-errors.mjs";
import {
  CHANGE_ERRORS, readConfirm, showConfirm,
} from "../utils/email-confirm.js";

const ERRORS = {
  expired: "That sign-in link expired. Ask for a new one below.",
  unknown: "That sign-in link was already used or isn't valid. Ask for " +
    "a new one below.",
  invalid: "That sign-in link isn't valid. Ask for a new one below.",
  // A link to a new email address that could not move the account
  // (#240).
  ...CHANGE_ERRORS,
};

const start = () => {
  const form = document.getElementById("login-form");

  if (!form) return;

  const ask = document.getElementById("login-ask");
  const sent = document.getElementById("login-sent");
  const notice = ask.querySelector("[data-login-notice]");
  const email = form.querySelector("#login-email");
  const error = form.querySelector("[data-error-for='email']");
  const submit = document.getElementById("login-submit");
  const params = new URLSearchParams(location.search);
  // A page that carries this form names its own way back (the gift
  // card redeem page, #1029).
  const next = form.dataset.next || params.get("next") || "";
  const reason = params.get("error");

  if (reason && ERRORS[reason]) {
    say(notice, ERRORS[reason]);
    notice.hidden = false;
  }

  // A change link that reached this page rather than the account
  // page (#345): a browser with no matching session.
  const panel = document.getElementById("login-confirm");
  const confirm = panel && readConfirm();

  if (confirm) {
    form.hidden = true;
    showConfirm(panel, confirm, () => {
      form.hidden = false;
    });
  }

  const fail = (message) => {
    email.classList.add("is-invalid");
    error.textContent = message;
    email.focus();
  };

  const showSent = () => {
    ask.hidden = true;
    sent.hidden = false;
  };

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isBusy(submit)) return;
    email.classList.remove("is-invalid");
    error.textContent = "";

    const value = email.value.trim();

    if (!looksLikeEmail(value)) {
      fail(fieldError("email", value));

      return;
    }

    // A guest's cart rides on the link, in case it opens in another
    // browser (#521): its lines and delivery choice only, never the
    // details typed (carryOf).
    const cart = carryOf(new Draft().load());
    const { ok, data } = await whileBusy(submit, api("/api/auth/request", {
      method: "POST",
      body: {
        email: value,
        next,
        website: form.querySelector("[name='website']").value,
        ...(cart ? { cart } : {}),
      },
    }));

    if (!ok) {
      fail((data && data.maintenance && data.message)
        || (data && data.errors && data.errors.email)
        ||"We couldn't send a link just now. Please try again.");

      return;
    }

    showSent();
  });

  // The button starts disabled in the markup, so a press before this
  // script runs can't submit natively and put the address in the URL
  // (#521).
  submit.disabled = false;

  document.getElementById("login-again").addEventListener("click", () => {
    sent.hidden = true;
    ask.hidden = false;
    email.focus();
  });
};

document.addEventListener("DOMContentLoaded", start);
