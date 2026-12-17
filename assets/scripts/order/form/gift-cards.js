// The order's gift cards on the page (#1029, step 4; docs/gift-cards.md,
// "Buying a card"): each its own line in the cart, with Edit and
// Remove, and, when they are all the order holds and all go by email,
// the words that stand in for Pickup or delivery. The cards are kept
// as the page posts them. A paid order being changed keeps its cards
// as stored, shown and sent back as they are, with no Edit or Remove:
// the server refuses any change to them.

import {
  CARDS_MAX, emailOnly, giftLinesOf, noPickup,
} from "../lib/gift-lines.mjs";
import { dollars } from "../lib/totals.mjs";
import { today } from "../lib/zoned.mjs";
import { all, qs } from "./dom.js";
import { GiftDialog } from "./gift-dialog.js";

// A card's value in cents: a stored line holds cents, a posted one
// dollars.
const centsOf = (line) => (line.card ? line.giftCard.amount
  : Math.round(line.giftCard.amount * 100));

// A saved card whose send day has passed, and the fix. Draft.
const STALE = "Its send day has passed. Edit the card to choose another.";

// A card as stored, with its value in cents, for the words.
const storedOf = (line) => ({ ...line.giftCard, amount: centsOf(line) });

export class GiftCards {
  // `form` is the order form, `cart` the cart's pane. `onChange` hears
  // that the cards changed.
  constructor({ form, cart }, { caps, timeZone, now, onChange }) {
    this.cards = [];
    this.fixed = false;
    this.drawn = null;
    this.timeZone = timeZone;
    this.now = now;
    this.onChange = onChange;
    this.list = qs(cart, "[data-cart-gift-lines]");
    this.template = qs(cart, "template[data-cart-gift-template]");
    this.noPickup = qs(form, "[data-no-pickup]");
    this.ways = qs(form, "[data-ways]");
    this.sums = { subtotal: qs(cart, "[data-total-row='subtotal']"),
      cards: qs(cart, "[data-total-row='gift-cards']") };
    this.buy = qs(form, "[data-buy-gift-card]");
    this.dialog = new GiftDialog(document.querySelector("[data-gift-dialog]"),
      { caps, timeZone, now, onSave: (card, i) => this.put(card, i),
        room: () => this.cards.length < CARDS_MAX });
    this.wire(cart);
  }

  wire(cart) {
    this.buy?.addEventListener("click", () => this.dialog.open());
    cart.addEventListener("click", (e) => {
      const line = e.target.closest("[data-cart-gift-line]");
      const i = line ? Number(line.dataset.index) : -1;

      if (i < 0) return;
      if (e.target.closest("[data-gift-edit]")) {
        this.dialog.open(this.cards[i].giftCard, i);
      } else if (e.target.closest("[data-gift-remove]")) {
        this.remove(i);
      }
    });
  }

  // A card the dialog took: a new one, or the one at `index` replaced,
  // whose Edit then has the focus the redrawn line took away.
  put(giftCard, index) {
    if (index === null) this.cards.push({ giftCard });
    else this.cards[index] = { giftCard };
    this.onChange();
    if (index !== null) this.focusLine(index);
  }

  // The card at `i` out of the cart, the focus on the card now in its
  // place, or the one before, or else on Buy a gift card.
  remove(i) {
    this.cards.splice(i, 1);
    this.onChange();
    if (!this.focusLine(Math.min(i, this.cards.length - 1))) {
      this.buy?.focus();
    }
  }

  // Focus on the Edit of the line at `i`. -> whether there is one
  focusLine(i) {
    const edit = i < 0 ? null
      : qs(this.list, `[data-index='${i}'] [data-gift-edit]`);

    edit?.focus();

    return !!edit;
  }

  // The cards of a saved draft, or of a paid order being changed
  // (`fixed`), from its lines.
  restore(lines, { fixed = false } = {}) {
    this.cards = giftLinesOf(lines);
    this.fixed = fixed;
  }

  clear() {
    if (!this.fixed) this.cards = [];
  }

  // The lines the order posts.
  lines() {
    return this.cards;
  }

  count() {
    return this.cards.length;
  }

  // What the cards come to, in cents.
  total() {
    return this.cards.reduce((sum, line) => sum + centsOf(line), 0);
  }

  // Whether the order is emailed cards alone: no pickup or delivery.
  emailOnly(items) {
    return items === 0 && emailOnly(this.cards
      .map((line) => ({ giftCard: storedOf(line) })));
  }

  // The cart's card lines and, for emailed cards alone, the words in
  // place of the ways. `items` is how many products the cart holds.
  render(items) {
    const only = this.emailOnly(items);
    const words = only ? noPickup(this.cards) : "";

    this.draw();
    this.noPickup.hidden = !only;
    if (this.noPickup.textContent !== words) this.noPickup.textContent = words;
    this.ways.hidden = only;
    this.drawSums(items);
  }

  // The cart's "Gift cards" row while it holds one, and no subtotal row
  // for cards alone (the form leaves its figure empty then).
  drawSums(items) {
    const held = this.cards.length > 0;

    this.sums.cards.hidden = !held;
    qs(this.sums.cards, "dd").textContent = held ? dollars(this.total()) : "";
    this.sums.subtotal.hidden = held && items === 0;
  }

  // Rebuilt only when the cards change, so a render between a press
  // and its release never takes the button away (as cart lines, #155).
  draw() {
    const day = today(this.now(), this.timeZone);
    const key = JSON.stringify([this.cards, day, this.fixed]);

    if (key === this.drawn) return;
    this.drawn = key;
    for (const row of all(this.list, ":scope > *")) row.remove();
    this.cards.forEach((line, i) => this.list.appendChild(this.lineOf(line,
      i, day)));
    this.list.hidden = this.cards.length === 0;
  }

  // One card's line: what it is and who it is for ("Gift card, to
  // Robin Example": James, 2026-12-16, no address and no way), its
  // value, a send day that has passed and, unless the order is paid,
  // Edit and Remove named for the card.
  lineOf(line, i, day) {
    const li = this.template.content.firstElementChild.cloneNode(true);
    const card = storedOf(line);

    li.dataset.index = String(i);
    // A card may name nobody (James, 2026-12-16): its address
    // stands in, and with neither the line says "Gift card" alone.
    const whom = card.to || card.email || "";
    const whose = whom ? ` for ${whom}` : "";

    qs(li, "[data-gift-what]").textContent = `${line.name
      || "Gift card"}${whom ? `, to ${whom}` : ""}`;
    qs(li, "[data-gift-value]").textContent = dollars(card.amount);
    const stale = qs(li, "[data-gift-stale]");

    stale.hidden = this.fixed
      || !(card.by === "email" && card.on && card.on < day);
    stale.textContent = stale.hidden ? "" : STALE;
    qs(li, "[data-gift-edit]").setAttribute("aria-label",
      `Edit gift card${whose}`);
    qs(li, "[data-gift-remove]").setAttribute("aria-label",
      `Remove gift card${whose} from your cart`);
    for (const button of all(li, "button")) button.hidden = this.fixed;

    return li;
  }
}
