// The gift card dialog (#1029, step 4; layouts/partials/order/
// gift-dialog.html): an amount by preset or typed, and how the card
// goes, checked as the server checks it (lib/gift-lines.mjs) before it
// joins the cart. A card set up without touching the send day goes
// with no day, so it is sent when the order is paid.

import { CARDS_MAX, readGiftLine } from "../lib/gift-lines.mjs";
import { today } from "../lib/zoned.mjs";
import { all, qs } from "./dom.js";

// The same day a year on: "2026-10-06" -> "2027-10-06".
const yearOn = (day) => `${Number(day.slice(0, 4)) + 1}${day.slice(4)}`;

const field = (root, name) => qs(root, `[data-gift-${name}]`);

// The preset buttons, drawn from data/gift-cards.json.
const presets = (root) => all(root, "[data-gift-preset]");

// The lowest preset's dollars, as its button holds them.
const lowest = (root) => String(Math.min(
  ...presets(root).map((b) => Number(b.value))
));

// A field out of the way: hidden, and its inputs disabled.
const stowed = (box, off) => {
  box.hidden = off;
  for (const input of all(box, "input")) input.disabled = off;
};

// The card as the page posts it, from what was typed. `day` is today.
const postedOf = (typed, day) => {
  const amount = Number(typed.amount);
  const on = typed.on && typed.on !== day ? { on: typed.on } : {};

  return {
    amount, ...(typed.anonymous ? { anonymous: true } : {}),
    by: typed.by, to: typed.to,
    ...(typed.by === "email" ? { email: typed.email, ...on } : {}),
    ...(typed.message ? { message: typed.message } : {}),
  };
};

export class GiftDialog {
  // `onSave(card, index)` takes a card the dialog checked, `index` the
  // place of the card being edited, or null for a new one. `room()`
  // says whether the cart has room for another card.
  constructor(root, { caps, timeZone, now, onSave, room }) {
    this.root = root;
    this.caps = caps;
    this.timeZone = timeZone;
    this.now = now;
    this.onSave = onSave;
    this.room = room;
    this.index = null;
    this.wire();
  }

  wire() {
    const { root } = this;

    root.addEventListener("click", (e) => {
      const preset = e.target.closest("[data-gift-preset]");

      if (preset) {
        field(root, "amount").value = preset.value;
        this.press();
      }
      if (e.target.closest("[data-gift-save]")) this.save();
      if (e.target.closest("[data-gift-cancel], [data-gift-close]")) {
        root.close();
      }
    });
    root.addEventListener("change", () => this.arrange());
    field(root, "amount").addEventListener("input", () => this.press());
  }

  // The preset whose dollars are the amount shows as pressed, and every
  // other one as not: a typed amount off every preset presses none.
  // aria-pressed is the state, and the stylesheet draws it (#505).
  press() {
    const amount = field(this.root, "amount").value.trim();

    for (const b of presets(this.root)) {
      b.setAttribute("aria-pressed", String(b.value === amount));
    }
  }

  // The fields the way asks for: an email address and a send day for
  // a card by email. Sent anonymously or not, the rest stay.
  arrange() {
    const by = (qs(this.root, "[data-gift-by]:checked") || {}).value;

    stowed(field(this.root, "email-only"), by !== "email");
  }

  // Opens for a new card, or with `card` (as posted) to edit it.
  open(card = null, index = null) {
    const { root } = this;
    const day = today(this.now(), this.timeZone);
    const c = card || {};

    this.index = index;
    field(root, "amount").value = c.amount ? String(c.amount)
      : lowest(root);
    this.press();
    field(root, "anonymous").checked = !!c.anonymous;
    qs(root, `[data-gift-by][value='${c.by === "print" ? "print"
      : "email"}']`).checked = true;
    field(root, "to").value = c.to || "";
    field(root, "email").value = c.email || "";
    field(root, "message").value = c.message || "";
    Object.assign(field(root, "on"), {
      value: c.on || day, min: day, max: yearOn(day),
    });
    field(root, "save").textContent = card ? "Save changes" : "Add to cart";
    this.say("");
    this.arrange();
    root.showModal();
  }

  // The dialog's error, tied to the field it is about (`name`, as
  // readGiftLine names it): the field is marked invalid, described by
  // the error, given the focus and scrolled into view, and the error
  // sits right under it (James, 2026-12-16). A refusal about no one
  // field stays above the buttons. With no text, every field is clear.
  say(text, name = null) {
    const error = field(this.root, "error");

    this.errorHome ||= { parent: error.parentNode, next: error.nextSibling };
    error.textContent = text;
    error.hidden = !text;
    for (const input of all(this.root, "input, textarea")) {
      input.removeAttribute("aria-invalid");
      input.classList.remove("is-invalid");
      if (input.getAttribute("aria-describedby") === error.id) {
        input.removeAttribute("aria-describedby");
      }
    }

    const at = text && name ? this.fieldFor(name) : null;

    this.place(error, at);
    if (at) {
      at.setAttribute("aria-invalid", "true");
      at.setAttribute("aria-describedby", error.id);
      at.classList.add("is-invalid");
      at.focus({ preventScroll: true });
      at.scrollIntoView({ block: "center" });
    }
  }

  // Puts the error under the field `at` (under its group when it has a
  // prefix, at the end of the choices for a radio), or back above the
  // buttons with no field.
  place(error, at) {
    const { parent, next } = this.errorHome;

    if (!at) {
      parent.insertBefore(error, next);

      return;
    }

    const box = at.closest(".input-group, fieldset") || at;

    if (box.matches("fieldset")) box.append(error);
    else box.after(error);
  }

  // The input a refusal of `name` is about: the first way's radio for
  // "by".
  fieldFor(name) {
    return name === "by" ? qs(this.root, "[data-gift-by]")
      : field(this.root, name);
  }

  typed() {
    const { root } = this;
    const value = (name) => field(root, name).value.trim();

    return {
      amount: value("amount"), anonymous: field(root, "anonymous").checked,
      by: (qs(root, "[data-gift-by]:checked") || {}).value || "",
      to: value("to"), email: value("email"), message: value("message"),
      on: value("on"),
    };
  }

  // Checked as the server checks it: refused, the dialog says why and
  // stays; taken, it closes and the card joins the cart.
  // A new card past the order's count is refused here, as the server
  // would refuse it.
  save() {
    const typed = this.typed();
    const now = this.now();
    const read = this.index === null && !this.room()
      ? { error: `An order holds up to ${CARDS_MAX} gift cards.` }
      : readGiftLine({ giftCard: typed },
        { now, timeZone: this.timeZone, caps: this.caps });

    if (read.error) {
      this.say(read.error, read.field);

      return;
    }
    this.root.close();
    this.onSave(postedOf(typed, today(now, this.timeZone)), this.index);
  }
}
