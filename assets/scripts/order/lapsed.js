// What the customer chose lapsed as they paid (W11d; UX's U1 to U3): a
// pickup time the farm's schedule dropped, or a day that closed. A
// blocking dialog (partials/order/lapsed.html) offers what is open
// now. It pays nothing: "Use this" puts the choice on the form and the
// customer pays again with the same button. Draft wording.

import { windowLabel } from "./lib/schedule.mjs";
import { appendWhole, setKept } from "../utils/keep-together.mjs";
import { drawPickupDays, drawRounds } from "./pickup-days.js";

// Keyed by the form's way: `scheduled` is scheduled pickup, the drop site
// and every market or pop-up in one list; `group` a buying group's
// rounds, Group orders (#749 item 8, James's words, 2026-11-21).
const NOUN = {
  onfarm: "pick-up time",
  scheduled: "pickup",
  delivery: "delivery day",
  group: "group order date",
};
const NONE = {
  onfarm: "No pick-up times are open right now",
  scheduled: "No pick-up days are open right now",
  delivery: "No delivery days are open right now",
  group: "No group orders are open right now",
};
const OTHER = {
  onfarm: "Choose a pick-up day or delivery instead",
  scheduled: "Choose on-farm pickup or delivery instead",
  delivery: "Choose on-farm pickup or a pick-up day instead",
  group: "Choose on-farm pickup, a pick-up day or delivery instead",
};
// What the choice is called in the lead: "Pay again once you've
// chosen another time".
const CHOSEN = {
  onfarm: "time", scheduled: "pickup", delivery: "day", group: "date",
};
const LEGEND = {
  onfarm: "Pick-up times", scheduled: "Pick-up days", delivery: "Days",
  group: "Group order date",
};
const USE = {
  onfarm: "Use this time",
  scheduled: "Use this pickup",
  delivery: "Use this day",
  group: "Use this date",
};

export class Lapsed {
  constructor(dialog, { onUse, onOther, place = () => null }) {
    this.dialog = dialog;
    this.onUse = onUse;
    this.onOther = onOther;
    // A location by its code, for a scheduled pickup's address.
    this.place = place;
    this.method = null;
    this.returnTo = null;

    if (!dialog) return;

    const q = (s) => dialog.querySelector(s);

    this.title = q("#order-lapsed-title");
    this.lead = q("#order-lapsed-lead");
    this.choices = q("[data-lapsed-choices]");
    this.legend = q("[data-lapsed-legend]");
    this.list = q("[data-lapsed-list]");
    this.use = q("[data-lapsed-use]");
    this.other = q("[data-lapsed-other]");
    this.never = q("[data-lapsed-never]");

    this.use.addEventListener("click", () => {
      const picked = this.list.querySelector("input:checked");

      if (!picked) return;

      // A scheduled pickup's value is its occurrence id, which the
      // form's picker takes whole; an on-farm time's is its date and
      // window.
      const [date, window] = ["scheduled", "group"].includes(this.method)
        ? [picked.value] : picked.value.split("|");

      this.close();
      this.onUse({ method: this.method, date, window: window || null });
    });
    this.other.addEventListener("click", () => {
      this.close();
      this.onOther(this.method);
    });
    this.never.addEventListener("click", () => this.close(true));
    // So is the close control at the top (#1068).
    q("[data-lapsed-close]").addEventListener("click",
      () => this.close(true));
    // Escape is "Never mind" too.
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      this.close(true);
    });
  }

  // `dates` is the fresh list for `method`, a way of the form, as
  // /api/dates gives it: for on-farm pickup, each day with its windows;
  // for scheduled pickup, its choices (lib/scheduled.mjs). `returnTo` gets
  // the focus back on "Never mind".
  open(method, dates, returnTo) {
    if (!this.dialog) return;

    const choices = method === "onfarm"
      ? dates.flatMap((d) => (d.windows || []).map((w) => ({
        // The time in full, as on the form's radios (#616), kept
        // on one line after the day.
        value: `${d.date}|${w.id}`, text: `${d.label}, `,
        kept: windowLabel(w),
      })))
      : dates.map((d) => ({
        value: d.value || d.date, text: d.text || d.label,
      }));
    const some = choices.length > 0;

    this.method = method;
    this.returnTo = returnTo || document.activeElement;
    // Each line through setKept, so its last two words share a line on
    // a phone (#596).
    setKept(this.title, some
      ? `That ${NOUN[method]} is no longer available`
      : NONE[method]);
    setKept(this.lead, some
      ? `Nothing has been charged. Pay again once you've chosen another ${
        CHOSEN[method]}.`
      : "Nothing has been charged. You can still choose another way to " +
        "get your order.");
    setKept(this.legend, LEGEND[method]);
    this.list.textContent = "";
    // Scheduled pickups in the order page's layout, grouped by date
    // (#703). The first offered is chosen.
    if (method === "scheduled") {
      drawPickupDays(this.list, dates, {
        place: this.place, name: "lapsed", id: "order-lapsed",
      });
    } else if (method === "group") {
      drawRounds(this.list, dates, {
        place: this.place, name: "lapsed", id: "order-lapsed",
      });
    } else {
      choices.forEach((choice, i) => {
        const node = document.getElementById("tpl-lapsed-choice").content
          .cloneNode(true);
        const input = node.querySelector("input");
        const label = node.querySelector("label");

        input.id = `order-lapsed-${i}`;
        input.value = choice.value;
        label.htmlFor = input.id;
        if (choice.kept) label.textContent = choice.text;
        else setKept(label, choice.text);
        if (choice.kept) appendWhole(label, choice.kept);
        this.list.appendChild(node);
      });
    }

    const first = this.list.querySelector("input");

    if (first) first.checked = true;
    this.choices.hidden = !some;
    this.use.hidden = !some;
    this.use.textContent = USE[method];
    // With nothing left of this way, the other ways are the way on;
    // Group orders keeps its approved words whole (#749 item 8).
    setKept(this.other, some || method === "group" ? OTHER[method]
      : OTHER[method].replace(/ instead$/, ""));
    this.other.classList.toggle("btn-primary", !some);
    this.other.classList.toggle("btn-link", some);

    this.dialog.showModal();
    (this.list.querySelector("input") || this.other).focus();
  }

  close(restore = false) {
    if (!this.dialog || !this.dialog.open) return;

    this.dialog.close();
    if (restore && this.returnTo && this.returnTo.focus) this.returnTo.focus();
  }
}
