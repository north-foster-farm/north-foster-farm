// Every email the farm sends, as pure functions of the record they
// describe. Each returns { subject, text, html }. The text version is
// the source; the HTML wraps the same lines in the site's look (the
// wordmark, a card, the green buttons) and prints the same words.
//
// The wording is James's, from his review of 2026-09-22 (each email
// rewritten in full; the replies are kept in
// .ignored/review-replies-2026-09-22.json). The shape he set: a
// greeting, the one sentence that matters in bold, the button, an
// "Order details" block that names the order, the lines without
// prices, and where and when; then the links; then a footer row.
//
// `links` is mailLinks(env) from site.mjs: { orders, contact, admin,
// order }. Any of them may be null (accounts off, no admin URL) and
// the row leaves it out.

import accounts from "../../../data/accounts.json" with { type: "json" };
import catalog from "../../../data/catalog.json" with { type: "json" };
import aliases from "../../../data/skuAliases.json" with { type: "json" };
import terms from "./terms.mjs";
import {
  isDeliveryDay, isScheduled, orderOccurrence,
} from "../../../assets/scripts/order/lib/dates.mjs";
import { pickupSchedule } from "./pickups.mjs";
import { dollars } from "../../../assets/scripts/order/lib/totals.mjs";
import {
  balanceNote,
} from "../../../assets/scripts/order/lib/balance-words.mjs";
import {
  cardWhere, cardWhom, goesByEmail, isGiftLine,
} from "../../../assets/scripts/order/lib/gift-lines.mjs";
import {
  current, currentSkus, heldOf, indexCatalog,
} from "../../../assets/scripts/order/lib/catalog.mjs";
import {
  addDays, dayName, label, today, weekday,
} from "../../../assets/scripts/order/lib/zoned.mjs";
import { RUNBOOK_ALERTS } from "./alerts-guide.mjs";
import { guideFor } from "./job-guide.mjs";
import { company } from "./company.mjs";
import { kit } from "./mail-kit.mjs";
import { typed, unmarked } from "./typed-text.mjs";
import {
  between, methodName, orderTypeName, packingGroup, packingKind,
  pickupWindow, placeOf, shortDay, streetAddress,
} from "./describe.mjs";
import { now as clock } from "./clock.mjs";
import {
  currentOptIn, dueOn, keptFee, paymentsOf, refundPlan,
} from "./records.mjs";

// How long a missed delivery is held for the customer to choose, from
// data/delivery.json.
const HOLD_DAYS = terms.delivery.holdDays;

// A delivery day as the miss emails name it: "next Thursday, October
// 15" when it is the same day a week on, else "on Wednesday, November
// 25" (a week the schedule moved, #640, or a holiday skipped).
const deliveryOn = (from, date) => (addDays(from, 7) === date
  ? `next ${dayName(weekday(date))}, ${label(date).replace(/^\w+, /, "")}`
  : `on ${label(date)}`);

// The first delivery day after `date`, as the functions' schedule has
// it (admin's nextDeliveryDay, which imports this file). The caller
// passes the schedule from the env it holds; process.env otherwise.
const deliveryAfter = (date, schedule = pickupSchedule()) => {
  let d = addDays(date, 1);

  while (!isDeliveryDay(d, terms, schedule)) d = addDays(d, 1);

  return d;
};

// A small count in words, as the emails write it: 7 is "seven".
const inWords = (n) => [
  "zero", "one", "two", "three", "four", "five", "six", "seven",
  "eight", "nine", "ten",
][n] || String(n);

const escape = (s) => String(s)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");

// A value set into the words (a customer's own, an address, an
// alert's detail, masked or not): its stars are its own, never James's
// marks, so each stands in as STAR through the markup pass and comes
// back as typed after it (round 3 of #1078). STAR is no private-use
// character, which lib/typed-text.mjs draws its mark from.
const STAR = "\u0000";
const ownStars = (value) => String(value).replaceAll("*", STAR);
const unstar = (s) => s.replaceAll(STAR, "*");

// The two marks James writes with: **bold** and _**bold italic**_.
// The HTML turns them into tags; the plain text drops them (#490). A
// bold span is bold whatever its typed text holds, stars included.
const BOLD = /\*\*(.+?)\*\*/g;
const inline = (s) => unstar(escape(s)
  .replace(/_\*\*(.+?)\*\*_/g, "<em><strong>$1</strong></em>")
  .replace(BOLD, "<strong>$1</strong>"));
const plain = (s) => unstar(s
  .replace(/_\*\*(.+?)\*\*_/g, "$1")
  .replace(BOLD, "$1"));

// Accepts a customer record or a bare name. A record with firstName or
// lastName greets by firstName alone, so an empty first name gives
// "Hi," and never the last name (#496); only a record with neither
// falls back to the first word of name.
const firstName = (who) => {
  if (who && typeof who === "object") {
    return who.firstName || who.lastName ? who.firstName || ""
      : firstName(who.name);
  }

  return String(who || "").trim().split(/\s+/)[0] || "";
};

// Blocks: text and HTML at once.
const p = (text) => ({ text, html: `<p>${inline(text)}</p>` });
const heading = (text) => ({
  text: `\n${text}`,
  html: `<h3 style="margin:24px 0 8px;font-size:16px">${escape(text)}</h3>`,
});
// The site's .btn-primary and .btn-outline-primary, inlined.
const BTN = "display:inline-block;padding:8px 16px;border-radius:4px;" +
  "font-weight:bold;line-height:1.5;text-decoration:none;";
const button = (text, url, { outline = false, tone = "primary" } = {}) => {
  const color = tone === "secondary" ? MUTED : GREEN;
  const look = outline
    ? `border:1px solid ${color};color:${color};background:#fff`
    : `border:1px solid ${GREEN};color:#fff;background:${GREEN}`;

  return {
    text: `${text}: ${url}`,
    html: `<p style="margin:20px 0"><a href="${escape(url)}" ` +
      `style="${BTN}${look}">${escape(text)}</a></p>`,
  };
};
// Steps to take in order, numbered.
const numbered = (items) => ({
  text: items.map((i, n) => `${n + 1}. ${i}`).join("\n"),
  html: `<ol>${items.map((i) => `<li>${inline(i)}</li>`).join("")}</ol>`,
});
const list = (items) => ({
  text: items.map((i) => `- ${i}`).join("\n"),
  html: `<ul>${items.map((i) => `<li>${inline(i)}</li>`).join("")}</ul>`,
});
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";

// A cell or list item is a string, or { text, html } when it needs
// its own markup.
const rich = (c) => (c && typeof c === "object"
  ? c : { text: String(c), html: inline(String(c)) });

// An identifier the farm will paste somewhere: monospace, selected
// whole by one click (user-select: all, which Apple Mail honours).
const mono = (text) => ({
  text,
  html: `<span style="font-family:${MONO};font-size:14px;` +
    `-webkit-user-select:all;user-select:all">${escape(text)}</span>`,
});

// A small table: aligned columns in text, a plain <table> in HTML that
// scrolls sideways inside the card when its columns need the room.
// `align` is per column: left (the default), right or center.
const CELL = "padding:4px 14px 4px 0;vertical-align:top;white-space:nowrap";
const table = (headers, rows, { align = [] } = {}) => {
  const cells = rows.map((r) => r.map(rich));
  const widths = headers.map((h, i) => Math.max(
    h.length, ...cells.map((r) => r[i].text.length)
  ));
  const pad = (s, i) => (align[i] === "right"
    ? s.padStart(widths[i]) : s.padEnd(widths[i]));
  const line = (arr) => arr.map(pad).join("  ").trimEnd();
  const cell = (tag, html, i, extra = "") =>
    `<${tag} style="${CELL};text-align:${align[i] || "left"}${extra}">${
      html}</${tag}>`;

  return {
    text: [line(headers), ...cells.map((r) => line(r.map((c) => c.text)))]
      .join("\n"),
    html: `<div style="overflow-x:auto;-webkit-overflow-scrolling:touch;` +
      `margin:12px 0"><table style="border-collapse:collapse;` +
      `font-size:16px"><thead><tr>${headers.map((h, i) =>
        cell("th", escape(h), i, ";border-bottom:1px solid rgba(0,0,0,.175)"))
        .join("")}</tr></thead><tbody>${cells.map((r) =>
        `<tr>${r.map((c, i) => cell("td", c.html, i)).join("")}</tr>`)
        .join("")}</tbody></table></div>`,
  };
};
// A list whose items may carry markup ({ text, html }) or a child
// list ({ text, children: [string] }). Child lists sit close under
// their parent, indented half the usual amount.
const treeText = (i) => {
  if (typeof i === "string") return `- ${i}`;
  if (!i.children) return `- ${i.text}`;

  return [`- ${i.text}`, ...i.children.map((c) => `  - ${c}`)].join("\n");
};
const treeHtml = (i) => {
  if (typeof i === "string") return `<li>${inline(i)}</li>`;
  if (!i.children) return `<li>${i.html}</li>`;

  return `<li>${inline(i.text)}<ul style="margin:2px 0 4px;` +
    `padding-left:1.25em">${i.children.map((c) => `<li>${inline(c)}</li>`)
      .join("")}</ul></li>`;
};
const tree = (items) => ({
  text: items.map(treeText).join("\n"),
  html: `<ul>${items.map(treeHtml).join("")}</ul>`,
});
// A command for the farm to run: monospace, the whole string selected
// by one click, wrapped rather than clipped. In text it stands on its
// own indented line.
const command = (cmd) => ({
  text: `\n    ${cmd}\n`,
  html: `<pre style="margin:8px 0 14px;padding:8px 12px;border-radius:4px;` +
    `background:#f3f5f4;font-family:${MONO};font-size:14px;` +
    `line-height:1.5;white-space:pre-wrap;word-break:break-all;` +
    `-webkit-user-select:all;user-select:all">${escape(cmd)}</pre>`,
});
// "Your orders | Contact us": the links that end a message. Pairs
// with a null URL are left out.
const row = (pairs) => {
  const kept = pairs.filter(([, url]) => url);

  return {
    text: `\n${kept.map(([t, u]) => `${t}: ${u}`).join("\n")}`,
    html: `<p style="margin:24px 0 0">${kept.map(([t, u]) =>
      `<a href="${escape(u)}" style="color:${GREEN}">${escape(t)}</a>`)
      .join(" | ")}</p>`,
  };
};

// The site's look, inlined: the system font stack (no web font, so no
// font file leaves the site), the wordmark in the header's green,
// cards with the account page's border, radius and shadow. The <style>
// block does what inline styles cannot: stop iOS Mail restyling the
// address and phone in the footer as blue links.
const GREEN = "#186243"; // $primary: the brand green, shaded 20%.
const INK = "#161a1e"; // $gray-900, the body text.
const MUTED = "#5e5e5f"; // $gray-600.
const FONT = "system-ui,-apple-system,'Segoe UI',Roboto," +
  "'Helvetica Neue',Arial,sans-serif";

const styles = () => `<style>
a[x-apple-data-detectors]{color:inherit!important;
text-decoration:none!important;font-size:inherit!important;
font-family:inherit!important;font-weight:inherit!important;
line-height:inherit!important}
u+#body a{color:inherit;text-decoration:none}
</style>`;

const header = (site) => (site
  ? `<p style="margin:0 0 20px;text-align:center"><img ` +
    `src="${site}/images/email/logo.png" width="280" ` +
    `alt="${escape(company.name)}" style="display:block;margin:0 auto;` +
    `width:280px;max-width:100%;height:auto;border:0"></p>`
  : `<p style="margin:0 0 20px;font-size:13px;font-weight:bold;` +
    `letter-spacing:.08em;text-transform:uppercase;color:${GREEN}">` +
    `${escape(company.name)}</p>`);

// Centred, the four lines James asked for.
const footerLines = [
  company.name,
  `${company.address.short || company.address.street}, ` +
    `${company.address.city}, ${company.address.state} ` +
    `${company.address.zip}`,
  company.email,
  company.phone && company.phone.display,
].filter(Boolean);
const footer = {
  text: footerLines.join("\n"),
  html: `<p style="margin:20px 0 0;font-size:13px;line-height:1.6;` +
    `text-align:center;color:${MUTED}">${
      footerLines.map(escape).join("<br>")}</p>`,
};

// The subject is the title; the body does not repeat it. A farm email
// carries a `tag`, a small gray capital line at the top of the card
// naming the kind of message, so the inbox reads at a glance.
// `center` aligns the card's text, button and links to the middle, as
// the footer already is (the account emails, #360).
const render = (title, blocks, links = {}, {
  tag = null, center = false,
} = {}) => {
  const tagged = tag
    ? [{
      text: tag.toUpperCase(),
      html: `<p style="margin:0 0 12px;font-size:12px;font-weight:bold;` +
        `letter-spacing:.12em;text-transform:uppercase;color:${MUTED}">${
          escape(tag)}</p>`,
    }, ...blocks]
    : blocks;
  const text = plain([title, "", ...tagged.map((b) => b.text), "",
    footer.text].join("\n"));
  const html = `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width">` +
    // Safari, and the staging outbox in it, would link the footer's
    // phone number and paint it blue; iOS Mail is held off by the
    // x-apple-data-detectors rule in the <style> block.
    `<meta name="format-detection" ` +
    `content="telephone=no, date=no, address=no, email=no">` +
    `<meta name="color-scheme" content="light">` +
    `<meta name="supported-color-schemes" content="light">` +
    `<title>${escape(title)}</title>${styles()}</head>` +
    `<body id="body" style="margin:0;padding:0;background:#fff;` +
    `font-family:${FONT};font-size:16px;color:${INK};line-height:1.63">` +
    `<div style="max-width:560px;margin:0 auto;padding:24px 16px">` +
    `${header(links.site)}` +
    `<div style="background:#fff;border:1px solid rgba(0,0,0,.175);` +
    `border-radius:5px;padding:20px 24px;` +
    `${center ? "text-align:center;" : ""}` +
    `box-shadow:0 2px 3px rgba(7,6,6,.2)">${
      tagged.map((b) => b.html).join("")
    }</div>${footer.html}</div></body></html>`;

  // Text a buyer typed, marked with typed(), stays plain to read and
  // never a link or a phone number (lib/typed-text.mjs).
  return unmarked({ text, html });
};

const contactUrl = (links) =>
  (links && links.contact) || `mailto:${company.email}`;

// The support address, a mailto link (#240): "[contact us]" in a
// paragraph is a link to it in the HTML and "contact us at sales@..."
// in the plain text. sales@, like every customer contact link (#400).
const SUPPORT = company.email;
const pSupport = (text) => ({
  text: text.replace("[contact us]", `contact us at ${SUPPORT}`),
  html: `<p>${inline(text).replace("[contact us]",
    `<a href="mailto:${escape(SUPPORT)}" style="color:${GREEN}">contact ` +
    "us</a>")}</p>`,
});

// The row every customer email ends on.
const customerFooter = (links = {}) => row([
  ["Your orders", links.orders], ["Contact us", contactUrl(links)],
]);

const adminFooter = (links = {}) => row([["Admin", links.admin]]);

const catalogIndex = indexCatalog(catalog);

// What an order line is called now (#321). The record keeps the label
// the customer saw at checkout, which goes stale when the catalog
// renames a product, so a line is named from the catalog by its SKU,
// through the aliases, as the order page names it. A SKU the catalog
// no longer has keeps its stored label.
const lineLabel = (l) => {
  const item = catalogIndex.get(current(l.sku, aliases));

  return item ? item.lineName : l.label;
};

// A gift card's line (#1029, step 4): its number, its value and where
// it goes, from the day the order was paid. The customer reads the
// value first, "Gift card No. 2026-002, $50, to Robin ...", and the
// farm after, as it reads every line's price. A line marked `held`
// (payments.mjs withHeld) is a card held by its inbox's count. The
// recipient's name is the buyer's typed text, kept from becoming a
// link or a phone number for the customer and the farm alike (#1066).
const giftCardLine = (l, order, prices) => {
  const day = today(new Date(order.paidAt || order.submittedAt || Date.now()),
    terms.timeZone);
  const value = dollars(l.giftCard.amount);
  const giftCard = { ...l.giftCard, to: typed(l.giftCard.to) };

  if (prices && l.held) {
    return `${l.name}, to ${cardWhom(giftCard)} by ` +
      `email once you send it (${value})`;
  }

  const where = cardWhere(giftCard, day, !!l.held);

  return prices ? `${l.name}, ${where} (${value})`
    : `${l.name}, ${value}, ${where}`;
};

// The message each card carries, for the farm: every line marked as
// the buyer's, so none passes for a line of the notice (#1029, step 4).
const cardMessages = (order) => order.lines
  .filter((l) => isGiftLine(l) && l.giftCard.message)
  .flatMap((l) => [p(`The message on ${l.name}, in the buyer's words:`),
    quoted(l.giftCard.message)]);

// The cards held by their inbox's count, for the farm, each with the
// command that sends it (criterion 32).
const heldCards = (order) => {
  const held = order.lines.filter((l) => isGiftLine(l) && l.held);

  return held.length ? [
    heading("Held cards"),
    p("Each card here goes to an inbox that has had 5 cards in the last " +
      "24 hours, so it waits for you. Check the order, then send it."),
    list(held.map((l) => `${l.name} is held: bin/nff giftcards send ${
      l.card}`)),
  ] : [];
};

// The payment's own receipt (Square's, or Venmo's) carries the money,
// so customer messages list what was ordered without pricing it.
const lines = (order, { prices = false } = {}) => list(order.lines.map(
  (l) => (isGiftLine(l) ? `${l.qty} × ${giftCardLine(l, order, prices)}`
    : `${l.qty} × ${lineLabel(l)}${
      prices ? ` (${dollars(l.lineTotal * 100)})` : ""}`)
));

// What a change took out of an order, as "1 × Sausage" lines: a line
// dropped whole, or the part of one that went down. `before` is the
// edit's record of the order as it was. James (T4, #192): removals sit
// in their own group at the top of every email that lists a change,
// never "0 ×" or a struck-through or muted line, since an email client
// may strip the styling.
//
// The order and its record before compare by each line's current SKU,
// since a change saves a renamed one under its new SKU (#287).
const heldBy = (lines) => new Map(Object.entries(heldOf(lines, aliases)));

const removedGroup = (order, before) => {
  const now = heldBy(order.lines);
  // A change never takes a gift card out (#1029, step 4).
  const gone = currentSkus(before.lines.filter((l) => !isGiftLine(l)),
    aliases)
    .map((l) => ({ ...l, qty: l.qty - (now.get(l.sku) || 0) }))
    .filter((l) => l.qty > 0)
    .map((l) => `${l.qty} × ${lineLabel(l)}`);

  return gone.length ? [heading("Removed"), list(gone)] : [];
};

// The lines of an order a customer changed: what was removed first,
// then the order as it stands, an increase marked "3 × Eggs (1 added)".
const changedLines = (order, before) => {
  const was = heldBy(before.lines);
  const removed = removedGroup(order, before);
  const standing = list(order.lines.map((l) => {
    if (isGiftLine(l)) return `${l.qty} × ${giftCardLine(l, order, false)}`;

    const d = l.qty - (was.get(current(l.sku, aliases)) || 0);

    return `${l.qty} × ${lineLabel(l)}${d > 0 ? ` (${d} added)` : ""}`;
  }));

  return removed.length
    ? [...removed, heading("Your order now"), standing]
    : [standing];
};

// The account's balances (#1029), above the total. The farm reads each
// kind, store credit first, and a customer one row, "Credit", both
// kinds together (2026-12-15: a customer read both rows too).
const balanceItems = (t, farm) => {
  if (farm) {
    return [
      t.credit ? `Store credit −${dollars(t.credit)}` : null,
      t.giftCard ? `Gift card −${dollars(t.giftCard)}` : null,
    ].filter(Boolean);
  }

  const used = (t.credit || 0) + (t.giftCard || 0);

  return used ? [`Credit −${dollars(used)}`] : [];
};

// `total` follows the Total line: "(was $94, you paid $7 more)".
// `farm` is set for the farm's emails.
const totalsBlock = (order, { total = "", farm = false } = {}) => {
  const t = order.totals;
  const items = [`Subtotal ${dollars(t.subtotal)}`];

  if (t.discountAmount) {
    items.push(
      `${t.discountLabel || "Discount"} −${dollars(t.discountAmount)}`
    );
  }
  if (order.fulfilment.method === "delivery") {
    const base = t.deliveryFee - (t.areaFee || 0);

    items.push(base ? `Delivery fee +${dollars(base)}` : "Delivery fee waived");
    if (t.areaFee) items.push(`Outside-area fee +${dollars(t.areaFee)}`);
  }
  if (t.giftCards) items.push(`Gift cards +${dollars(t.giftCards)}`);
  items.push(...balanceItems(t, farm));
  items.push(`Total ${dollars(t.total)}${total ? ` ${total}` : ""}`);

  return list(items);
};

// The order number: a plain line by default; `copyable` sets it the
// way a one-time code is shown, large, spaced, monospace, selected
// whole by one click, for whoever has to paste it somewhere (the farm
// into a command, a customer into a Venmo note).
const orderNumber = (order, {
  copyable = false, label = "Order number",
} = {}) => (copyable
  ? {
    text: `${label}: **${order.id}**`,
    html: `<p style="margin:12px 0 4px;font-size:13px;color:${MUTED}">` +
      `${escape(label)}</p><p style="margin:0 0 12px"><span style="` +
      `display:inline-block;padding:6px 12px;border:1px solid ` +
      `rgba(0,0,0,.175);border-radius:4px;background:#f3f5f4;` +
      `font-family:${MONO};font-size:20px;letter-spacing:.06em;` +
      `-webkit-user-select:all;user-select:all">${escape(order.id)}</span></p>`,
  }
  : p(`${label}: **${order.id}**`));

// "Order type: Delivery" and the two lines under it.
const orderType = (order) => {
  const f = order.fulfilment;

  // Emailed gift cards alone (#1029, step 4): nothing to hand over.
  if (f.method === "email") return [p(goesByEmail(order.lines))];
  const when = label(f.date);
  const items = f.method === "delivery"
    ? [
      `Arrives: ${when}, between ${between(terms.delivery.window)}`,
      `Address: ${streetAddress(f.delivery)}`,
    ]
    : isScheduled(f)
      ? [
        `When: ${when}, between ${between(placeOf(order).window)}`,
        `Where: ${placeOf(order).place}`,
      ]
      : [
        `When: ${when}, ${pickupWindow(order)}`,
        `Where: ${company.address.street}, ${company.address.city}, ` +
          `${company.address.state} ${company.address.zip}`,
      ];

  return [p(`Order type: **${orderTypeName(f)}**`), list(items)];
};

// The pickup window for a labelled line: "Thursday, October 8,
// 9:00 AM – 12:00 PM".
const windowPhrase = (order) =>
  `${label(order.fulfilment.date)}, ${pickupWindow(order)}`;

// The block that names the order, in every customer email about one.
const orderDetails = (order) => [
  heading("Order details"),
  orderNumber(order),
  lines(order),
  ...orderType(order),
];

// The customer's own instructions, as one line.
const instructions = (order) => {
  const d = order.fulfilment.delivery || {};
  const notes = [d.notes, order.notes].filter(Boolean)
    .map((n) => String(n).trim().replace(/[.!?]?$/, "."));

  return notes.join(" ");
};

// Sent when the order is paid, which books every way to get it,
// pickup times included (W11d). Square sends the receipt, so this one
// does not price anything either. On the customer's first order it
// says, once, that the order made them an account (#114); that needs
// the account pages, so only with `orderUrl`.
// The opening of a confirmation: the payment, or with nothing paid in
// money, no payment at all, never one of $0 (#1029).
const confirmedOpening = (order) => {
  const thanks = `Thanks, ${firstName(order.customer)}.`;
  const total = dollars(order.totals.total);

  if (!order.totals.total) {
    // Covered by the balances (#1029): no payment to name, and an
    // on-farm pickup still hears its time is set.
    return p(order.fulfilment.method === "onfarm"
      ? `${thanks} Your pick-up time is set, and your order is confirmed.`
      : `${thanks} Your order is confirmed.`);
  }

  return order.fulfilment.method === "onfarm"
    ? p(`${thanks} We received your payment of ${total}, and your pick-up ` +
      "time is set. Your order is confirmed.")
    : p(`${thanks} Your payment of ${total} came through and your order ` +
      "is confirmed.");
};

// The order's total before the balances came off (#1029): what the
// farm's subject names, so an order they cover never reads "$0".
// Draft for the owner.
const beforeBalances = (order) => order.totals.total
  + (order.totals.credit || 0) + (order.totals.giftCard || 0);

// What the account's credit paid (#1029, the copy deck's A6): an
// order it covers says so, then the order's total before the credit,
// the credit, both kinds together, and what was paid in money, so the
// three add up (James, 2026-12-16: a lone "Credit: $25" left the
// amount unclear. 2026-12-15: a row for each kind, gift card first).
// He approved the words that day.
const balancesPaid = (order) => {
  const t = order.totals;
  const used = (t.giftCard || 0) + (t.credit || 0);

  if (!used) return [];

  return [
    ...(t.total ? [] : [p(balanceNote(used, 0))]),
    list([
      `Order total: ${dollars(beforeBalances(order))}`,
      `Credit: −${dollars(used)}`,
      ...(t.total ? [`Paid: ${dollars(t.total)}`] : []),
    ]),
  ];
};

export const orderConfirmed = (order, {
  orderUrl, links, firstOrder = false,
} = {}) => {
  const title = "Your order is confirmed";
  const blocks = [
    confirmedOpening(order),
    ...balancesPaid(order),
    ...orderDetails(order),
  ];

  if (orderUrl) {
    // Wording approved by James, 2026-10-22 (#114).
    if (firstOrder) {
      blocks.push(p("Your email address is your account with us. Sign " +
        "in any time with a link we email you. There's no password."));
    }
    blocks.push(button("View or edit this order", orderUrl));
    if (order.fulfilment.method === "onfarm") {
      blocks.push(button("Reschedule pickup", orderUrl, { outline: true }));
    }
  }
  blocks.push(customerFooter(links));

  return { subject: title, ...render(title, blocks, links) };
};

// Wednesday night, for every paid delivery going out tomorrow.
export const deliveryReminder = (order, {
  orderUrl, settingsUrl, links,
} = {}) => {
  const d = order.fulfilment.delivery || {};
  const title = "Your delivery is tomorrow";
  const notes = instructions(order);
  const blocks = [
    p("Tomorrow is delivery day! Your order will arrive between " +
      `${between(terms.delivery.window)}.`),
    p("Please remember to:"),
    list([
      "Leave your cooler with ice outside in the morning",
      "Provide gate or door codes, if needed",
    ]),
    p(`We'll look for your cooler here: _**${
      d.cooler || "wherever you told us"}.**_`),
  ];

  if (d.gate) blocks.push(p(`Gate or door code you gave us: _**${d.gate}**_`));
  if (notes) blocks.push(p(`Your notes and instructions: _**${notes}**_`));
  blocks.push(...orderDetails(order));
  if (orderUrl) blocks.push(button("View or edit this order", orderUrl));
  if (settingsUrl) {
    blocks.push(button("Turn off delivery reminders", settingsUrl,
      { outline: true, tone: "secondary" }));
  }
  blocks.push(customerFooter(links));

  return { subject: title, ...render(title, blocks, links) };
};

// A year without interaction (#189, D-189): the one notice, sent once.
// The account stays; they are off farm news if they were on it.
// `wasSubscribed` says whether this run took them off. DRAFT: every
// line is for James's approval (Q8).
export const quietNotice = (customer, {
  accountUrl = null, links, wasSubscribed = false,
} = {}) => {
  const title = "Your account is still here";
  const name = firstName(customer);
  const blocks = [
    p(name ? `Hi ${name},` : "Hi,"),
    p("It's been a year since you last signed in or ordered from us, " +
      "so we wanted to let you know where things stand."),
  ];

  if (wasSubscribed) {
    blocks.push(p("We've stopped sending you our Farm News emails. You " +
      "can turn them back on in your account settings at any time."));
  }
  blocks.push(
    p("You don't need to do anything. Your account stays open, and " +
      "we'll be glad to see you whenever you're back."),
    p("If you'd rather we didn't keep your details, you can delete them " +
      "in one click in your account settings."),
  );
  if (accountUrl) blocks.push(button("Go to your account", accountUrl));
  blocks.push(customerFooter(links));

  return { subject: title, ...render(title, blocks, links) };
};

// After a customer changes the date, the details or the items of an
// order. `difference` (cents) is set when the items changed: what they
// paid more, or what went back, and the new totals. `before` is the
// edit's record of the order as it was, which marks each line.
// What an order cost before credit came off: its total is the money
// due once credit paid (2026-12-15: "was $0" for one credit paid).
const costOf = (t) => t.total + (t.credit || 0) + (t.giftCard || 0);

// What a lower order sent back, each on a line of its own: the credit,
// then a refund of money, and its timing only then.
const changeBack = ({ credit, money }) => [
  ...credit ? [p(`We put ${dollars(credit)} back on your account as ` +
    "credit.")] : [],
  ...money && credit ? [p(`You were refunded ${dollars(money)}.`)] : [],
  ...money ? [p("Most refunds arrive within a few business days.")] : [],
];

// `returned` is what the change sent back, { credit, money } (records
// .mjs wentBack), all of a lower difference as money when not given.
export const orderChanged = (order, {
  orderUrl, links, difference = null, before = null, returned = null,
} = {}) => {
  const title = "Your order is updated";
  const f = order.fulfilment;
  const notes = instructions(order);
  const blocks = [
    p(`${firstName(order.customer)}, your order has been updated.`),
    orderNumber(order),
    ...(before ? changedLines(order, before) : [lines(order)]),
  ];

  if (difference !== null) {
    // What a lower order sent back: money, credit, or both.
    const back = returned || { credit: 0, money: Math.max(0, -difference) };
    const was = before ? [`was ${dollars(costOf(before.totals))}`] : [];

    if (difference > 0) {
      was.push(`you paid ${dollars(difference)} more`);
    } else if (back.money && !back.credit) {
      was.push(`you were refunded ${dollars(back.money)}`);
    }
    blocks.push(totalsBlock(order, {
      total: was.length ? `(${was.join(", ")})` : "",
    }), ...changeBack(back));
  }
  const idOf = (x) => (orderOccurrence(terms, x) || {}).id || null;
  const was = before && before.method && before.date
    && isScheduled(before) && isScheduled(f) && idOf(before) !== idOf(f)
    ? placeOf({ fulfilment: before }) : null;

  if (was) {
    // Draft wording, for communications and James.
    blocks.push(p(`Before: ${was.place}, ${label(before.date)}, between ${
      between(was.window)}`));
  }
  blocks.push(...orderType(order));

  if (f.method === "delivery" && f.delivery) {
    blocks.push(p(`Where will we find your cooler? _**${
      f.delivery.cooler || "you haven't said"}**_`));
    if (f.delivery.gate) {
      blocks.push(p(`Gate or door code: _**${f.delivery.gate}**_`));
    }
  }
  if (notes) blocks.push(p(`Other notes or instructions: _**${notes}**_`));
  if (orderUrl) blocks.push(button("View or edit this order", orderUrl));
  blocks.push(customerFooter(links));

  return { subject: title, ...render(title, blocks, links) };
};

// "October 15": the emails name the weekday themselves.
const dayAfter = (iso, days) => label(addDays(iso, days)).replace(/^\w+, /, "");

// A customer's delivery the farm could not leave (#193), held seven
// days for them to choose (C8). The fee the attempt kept decides the
// wording: kept, the customer is warned before choosing that it stays
// whatever they choose; waived, everything comes back (James, C3). A
// farm or weather miss gets movedDelivery instead (C7). James approved
// the words on 2026-10-26 (#304) and again, both versions as written,
// on 2026-11-02 (#237). The hold runs to the
// order's `question.until`; an email sent after the day of the miss (a
// resend, a late mark) names that day instead of "today".

// What we saw, not what the customer did (C6a, James's words).
const missedReason = (order) => {
  const a = order.attempted || {};
  const d = order.fulfilment.delivery || {};
  const where = [d.address1, d.town].filter(Boolean).join(", ");
  const unreached = "and we couldn't reach you by phone, text, or the " +
    "doorbell";

  if (a.cause === "no-access") {
    return "we couldn't get to where you asked us to leave it" +
      `${a.detail ? ` (${a.detail})` : ""}, ${unreached}`;
  }
  if (a.cause === "no-address") {
    return `we couldn't find your address as you gave it (${where}), ` +
      "and we couldn't reach you";
  }
  if (a.cause === "no-cooler" && d.cooler) {
    return `we didn't find a cooler where you told us (${d.cooler}), ${
      unreached}`;
  }

  // F1's line, for no-cooler without a place and for an attempt
  // recorded before the causes.
  return "there was no cooler out, and we couldn't reach you";
};

// The day of a miss as both emails name it: "today" on the day, and
// "on Thursday, October 8" once the day is past (a resend, a late
// mark). Every miss is dated: `orders attempted` has written the date
// since 2026-09-28 (#237).
const missedOn = (date, now) => {
  const late = today(now, terms.timeZone) > date;

  return { late, day: late ? `on ${label(date)}` : "today" };
};

// What a cancel would send back, as refundPlan (records.mjs) splits it,
// finishing "we'll ...": a refund, credit on the account, or, for both,
// the sum, which `backApart` then spells out (2026-12-15: a refund of
// the money due, which credit had brought to $0 or less).
const sendsBack = ({ credit, money }, what = "") => {
  if (!credit) return `refund ${dollars(money)}${what}`;
  if (!money) {
    return `put ${dollars(credit)} back on your account as credit${what}`;
  }

  return `send ${dollars(credit + money)} back${what}`;
};

// The end of a cancel's offer, ", and we'll ..." and " and ...", or
// nothing when nothing would come back (an order nothing paid for).
const andBack = (back, what = "") => (back.credit + back.money
  ? `, and we'll ${sendsBack(back, what)}` : "");
const thenBack = (back, what = "") => (back.credit + back.money
  ? ` and ${sendsBack(back, what)}` : "");

// A cancel that refunds money alone, everything that is left of it.
const refundsAll = (back) => !back.credit && back.money > 0;

// Both parts of a cancel that sends back money and credit, each on a
// line of its own, so neither is taken for the other.
const backApart = ({ credit, money }) => (credit && money
  ? [p(`If you cancel, a refund of ${dollars(money)} goes back the way ` +
      "you paid."),
  p(`The other ${dollars(credit)} goes back on your account as credit.`)]
  : []);

// `cents` is what a cancel refunds, admin.refundPreview's: a used gift
// card's value is kept back (#1029, criterion 29). Without it, all
// that is left.
export const missedDelivery = (order, {
  pickUrl, links, now = new Date(), schedule, cents,
} = {}) => {
  const title = "We couldn't deliver your order";
  const fee = keptFee(order);
  const { date } = order.fulfilment;
  const { late, day } = missedOn(date, now);
  const next = deliveryOn(date, deliveryAfter(date, schedule));
  const hold = label((order.question && order.question.until)
    || addDays(date, HOLD_DAYS));
  // What a cancel now sends back, by kind, after any refund or change
  // (2026-12-15: what the order cost, earlier refunds aside).
  const back = refundPlan(order, cents);
  const items = " for your items";
  const blocks = [
    p(`Hi ${firstName(order.customer)},`),
    p(`We came by ${day} with your order ` +
      `but couldn't leave it: ${missedReason(order)}. Your order is back ` +
      "at the farm."),
  ];

  if (fee) {
    blocks.push(
      p("Please choose what you'd like us to do:"),
      list([
        `Deliver it ${next}, for another ` +
          "delivery fee " +
          `of ${dollars(fee)}`,
        "Have it ready for on-farm pickup or one of our pick-up days, at " +
          "no charge",
        `Cancel it${andBack(back, items)}`,
      ]),
      ...backApart(back),
      p(`${late ? "That day's" : "Today's"} delivery fee of ${
        dollars(fee)} isn't refunded, ` +
        "whichever you choose."),
      p(`We'll hold your order until ${hold}. If you haven't chosen by ` +
        `then, we'll cancel it${thenBack(back, items)}.`)
    );
  } else {
    const all = refundsAll(back);

    blocks.push(
      p("Please choose what you'd like us to do:"),
      list([
        `Deliver it ${next}, at no extra charge`,
        "Have it ready for on-farm pickup or one of our pick-up days",
        all ? `Cancel it for a full refund of ${dollars(back.money)}`
          : `Cancel it${andBack(back)}`,
      ]),
      ...backApart(back),
      p(`We'll hold your order until ${hold}. If you haven't chosen by ` +
        `then, we'll cancel it${all ? " and refund it in full"
          : thenBack(back)}.`)
    );
  }
  if (pickUrl) blocks.push(button("Reschedule or cancel", pickUrl));
  blocks.push(...orderDetails(order), customerFooter(links));

  return { subject: title, ...render(title, blocks, links) };
};

// Our own miss or the weather's (C7): no fee, no choice asked for. We
// have moved it to the next delivery day; they may pick otherwise.
// `order` is the moved record, and `attempted.date` the day we missed;
// a holiday a week on puts the new day further out, and the email
// names it without "next". James approved the words on 2026-11-02
// (#237), with "work for you" and the missed day named when the email
// goes out later; `orders attempted` sends it.
export const movedDelivery = (order, {
  pickUrl, links, now = new Date(), cents,
} = {}) => {
  const a = order.attempted || {};
  const date = order.fulfilment.date;
  const next = addDays(a.date, 7) === date;
  // The day it moved to by its own name: a week the schedule moved
  // delivers on another weekday (#640).
  const dayOf = dayName(weekday(date));
  const when = next ? `next ${dayOf}` : dayOf;
  const title = `Your delivery has moved to ${next ? when : label(date)}`;
  const { day } = missedOn(a.date, now);
  const why = a.cause === "weather"
    ? `The weather kept us from delivering your order ${day}`
    : `We weren't able to deliver your order ${day}`;
  // What a cancel now sends back, by kind (2026-12-15: the order's
  // total, earlier refunds aside), as missedDelivery's `cents`.
  const back = refundPlan(order, cents);
  const any = back.credit + back.money > 0;
  const cancel = refundsAll(back)
    ? `cancel for a full refund of ${dollars(back.money)}`
    : `cancel${andBack(back)}`;
  const blocks = [
    p(`Hi ${firstName(order.customer)},`),
    p(`${why}, so we've moved your delivery to ${when}, ${
      dayAfter(date, 0)}. You don't need to do anything.`),
    p(`If ${next ? when : "that day"} doesn't work for you, you can ` +
      "choose another day, switch to on-farm pickup or one of our pick-up " +
      `days, or ${cancel}${any ? ", delivery fee included" : ""}.`),
    ...backApart(back),
  ];

  if (pickUrl) blocks.push(button("Reschedule or cancel", pickUrl));
  blocks.push(...orderDetails(order), customerFooter(links));

  return { subject: title, ...render(title, blocks, links) };
};

// Why the farm cancelled (T2a, James's list of 2026-09-28): the
// customer always gets a sentence written in advance, never one typed
// in a hurry. The keys are `bin/nff orders cancel --reason`; anything
// else is `--reason-text`. A customer we won't serve gets no reason by
// email (T2b); James writes to them himself. A site bug is "mistake"
// (T2c).
export const CANCEL_REASONS = {
  "sold-out": () => "Something in your order sold out before our stock " +
    "count caught up. We're sorry we didn't catch it before you placed " +
    "your order.",
  delay: (order) => "We couldn't get your order ready in time for " +
    `${label(order.fulfilment.date)}.`,
  weather: (order) => `For everyone's safety, we won't ${
    order.fulfilment.method === "delivery" ? "deliver" : "open for pickup"
  } on ${label(order.fulfilment.date)} due to severe weather.`,
  emergency: () => "Something urgent came up on the farm that needs us " +
    "that day.",
  mistake: () => "We made a mistake with your order, so we had to cancel " +
    "it. We're sorry we didn't catch it before you placed your order.",
};

// After a cancellation: always a notice of the money that went back
// (T1a), since an order is only placed once it is paid. `by` is who
// ended it: "farm", "customer" or "hold" (the seven-day hold after a
// miss ran out, C8). `refunded`, in cents, is what this cancellation
// sends back: the items only when a missed delivery kept its fee.
// `refundedOn` (ISO) says it went back earlier instead. `credited`,
// in cents, is what went back to the account's balances, both kinds
// named as one, credit (2026-12-15), and `refunded` then the money
// alone; `creditLater` says the farm has yet to put it back. The
// farm's `reason` (a CANCEL_REASONS key) or `reasonText` is its one
// line why.
export const orderCancelled = (order, {
  by = "farm", refunded = 0, refundedOn = null, reason = null,
  reasonText = "", links, credited = 0, creditLater = false,
} = {}) => {
  const title = "Your order is canceled";
  const blocks = [p(`Hi ${firstName(order.customer)},`)];
  const fee = keptFee(order);
  // The way as a customer names it, not the model's name.
  const way = order.fulfilment.method === "delivery" ? "delivery"
    : order.fulfilment.method === "onfarm" ? "on-farm pickup" : "pickup";
  const cancelled = `We canceled your order for ${way} on ${
    label(order.fulfilment.date)}`;

  if (by === "hold") {
    blocks.push(p(`We held your order for ${inWords(HOLD_DAYS)} days and ` +
      "didn't hear from you, so we've canceled it."));
  } else if (by === "customer") {
    // After a missed delivery the miss prompted it, so no "as
    // requested" (C4, 2A and 2B).
    blocks.push(p(order.attempted ? `${cancelled}.` : `${cancelled}, ` +
      "as requested."));
  } else {
    blocks.push(p(`${cancelled}.`));

    const why = CANCEL_REASONS[reason]
      ? CANCEL_REASONS[reason](order)
      : String(reasonText || "").trim();

    if (why) blocks.push(p(why));
  }

  if (credited > 0) {
    blocks.push(p(`**${creditLater ? `${dollars(credited)} goes`
      : `We put ${dollars(credited)}`} back on your account as credit.**`));
  }
  if (refunded > 0) {
    blocks.push(p(refundedOn
      ? `**We refunded ${dollars(refunded)} on ${
        label(today(new Date(refundedOn), terms.timeZone))}.**`
      : `**A refund of ${dollars(refunded)} is on its way.**`));
  }
  // A kept fee is explained whatever went back, money or credit
  // (2026-12-15: only beside a refund of money).
  if (fee && (refunded > 0 || credited > 0)) {
    blocks.push(p(`The delivery fee of ${dollars(fee)} isn't refunded ` +
      "because we made the trip."));
  }
  if (refunded > 0) {
    blocks.push(p("Most refunds arrive within a few business days."));
  }
  blocks.push(orderNumber(order), customerFooter(links));

  return { subject: title, ...render(title, blocks, links) };
};

// Why the farm granted store credit (#1029, the copy deck's A5), in
// the form of CANCEL_REASONS: the keys are `bin/nff credit grant
// --reason`, and anything else is `--reason-text`. Drafts for James.
export const CREDIT_REASONS = {
  late: "It's our thanks for your patience with a late order.",
  mistake: "We made a mistake with your order, and this is our way of " +
    "making it right.",
  short: "Something was missing from your order, and this makes up for it.",
  thanks: "It's our thanks for being a customer.",
};

// The opening of a grant's email: a buying group's orders earned it,
// or the farm gave it, for a reason by key or in the farm's own words.
const grantOpening = (entry, groupName) => {
  const amount = dollars(entry.amount);
  const from = entry.from || {};

  if (from.kind !== "farm") {
    return `Orders in ${groupName || "your group"} earned you ${amount} ` +
      "in credit.";
  }

  const why = from.reason === "text" ? String(from.text || "").trim()
    : (Object.hasOwn(CREDIT_REASONS, from.reason)
      ? CREDIT_REASONS[from.reason] : "");

  return `We added ${amount} in credit to your account.${
    why ? ` ${why}` : ""}`;
};

// A store credit grant has landed on an account (#1029, A5): the
// amount, and why. It never expires (2026-12-15). `entry` is the
// ledger's grant, `name` the customer's first name, `groupName` the
// name of the group whose orders earned it. The customer reads it as
// credit, the one balance (2026-12-15: "store credit", which paid for
// products alone).
export const creditGranted = (entry, {
  name = "", groupName = "", links = {},
} = {}) => {
  const title = "We added credit to your account";
  const blocks = [
    p(name ? `Hi ${name},` : "Hi,"),
    p(grantOpening(entry, groupName)),
  ];

  if (links.order) blocks.push(button("Start an order", links.order));
  blocks.push(
    p("Credit pays for products and delivery fees, not a gift card. " +
      "At checkout, check \"Use credit\"."),
    customerFooter(links)
  );

  return { subject: title, ...render(title, blocks, links) };
};

// The farm decided on an address outside the usual area.
export const addressDecision = (customer, decision, { links } = {}) => {
  const a = customer.address || {};
  const where = `${a.address1 || ""}, ${a.town || ""} ${a.zip || ""}`.trim();
  const approved = decision === "approved";
  const title = approved
    ? "We can deliver to your address"
    : "We can't deliver to your address";
  const blocks = [p(`Hi ${firstName(customer)},`)];

  if (approved) {
    blocks.push(p(`Good news! We can deliver to you at ${where}.`));
    if (links && links.order) {
      blocks.push(button("Start a delivery order", links.order));
    }
  } else {
    blocks.push(p(`Unfortunately, ${where} is outside our delivery ` +
      "area. On-farm pickup and our pick-up days are open to everyone, " +
      "with no minimum and no fee."));
  }
  blocks.push(customerFooter(links));

  return { subject: title, ...render(title, blocks, links) };
};

// The sign-in link.
export const magicLink = (email, url, {
  minutes = accounts.signInLinkMinutes, links,
} = {}) => {
  const title = `Your secure sign-in link to ${company.name}`;
  const blocks = [
    p(`Sign in to ${company.name}. This link works once, for the next ` +
      `${minutes} minutes.`),
    button("Sign in", url),
    p("If you didn't ask for this, you can ignore it."),
    row([["Need help? Contact us", contactUrl(links)]]),
  ];

  return { subject: title, ...render(title, blocks, links, { center: true }) };
};

// The link from a buying group's sign-up page (#495): it signs in
// and joins the group in one step. Draft wording for James.
// `news` when the sign-up form's Farm News box was ticked: the address's
// owner reads that here, and following the link is their consent
// (#495, qa 6455105350). The sentence is a draft for James.
export const JOIN_NEWS = "The Farm News box was ticked, so this link " +
  "also signs you up for Farm News.";

export const groupJoinLink = (email, url, {
  minutes = accounts.signInLinkMinutes, links, group = "the group",
  news = false,
} = {}) => {
  const title = `Join ${group} at ${company.name}`;
  const blocks = [
    p(`This link signs you in to ${company.name} and adds you to ` +
      `${group}. It works once, for the next ${minutes} minutes.`),
    ...(news ? [p(JOIN_NEWS)] : []),
    button("Join the group", url),
    p("If you didn't ask for this, you can ignore it."),
    row([["Need help? Contact us", contactUrl(links)]]),
  ];

  return { subject: title, ...render(title, blocks, links, { center: true }) };
};

// A customer's own email change (#240), in two parts: the link to the
// new email address, which alone moves the account, and the word to the
// old one once it has moved. James's approved wording (#303,
// 2026-10-26: say what the link does, never "click the button").
export const emailChangeLink = (email, url, {
  minutes = accounts.signInLinkMinutes, links,
} = {}) => {
  const title = `Confirm your new email address for ${company.name}`;
  const blocks = [
    p(`Confirm your new ${company.name} email address. This link works ` +
      `once, for the next ${minutes} minutes.`),
    button("Confirm new email address", url),
    p("If you didn't ask for this, you can ignore it."),
  ];

  return { subject: title, ...render(title, blocks, links, { center: true }) };
};

export const emailChanged = (from, to, { links } = {}) => {
  const title = `The email address on your ${company.name} account ` +
    "was changed";
  const blocks = [
    p(`Your email address has been changed from ${from} to ${to}. ` +
      "Order emails and Farm News, if you get it, will be sent to the " +
      "new email address from now on."),
    pSupport("If you didn't make this change, [contact us] right away."),
  ];

  return { subject: title, ...render(title, blocks, links, { center: true }) };
};

// --- List mail (#273) ----------------------------------------------
//
// Mail to the list, as against mail about an order: the welcome, the
// old list's invitation and, later, newsletters. The same look as the
// rest (the wordmark, the card, the green), with what list mail
// needs on top: a hero image, images with captions, preview text, a
// footer that says why it came and how to stop it, and the farm's
// postal address (CAN-SPAM). It follows the reader's dark mode where
// the mail app allows it; the order emails stay light.

// The dark palette, from the site's colors lifted for a dark ground.
const DARK = {
  ground: "#111513",
  card: "#1b201d",
  ink: "#e7eae8",
  muted: "#a9b0ac",
  green: "#8fd1ae",
  button: "#23794f",
  edge: "rgba(255,255,255,.16)",
};

// Apple Mail, iOS Mail and Outlook for Mac honor the media query;
// Outlook.com marks its dark mode with [data-ogsc]. Gmail ignores
// both and shows the light version. The wordmark is dark green, so in
// dark mode it is drawn light.
const darkStyles = `<style>
@media (prefers-color-scheme:dark){
.nff-ground{background:${DARK.ground}!important}
.nff-card{background:${DARK.card}!important;
border-color:${DARK.edge}!important}
.nff-ink,.nff-ink p,.nff-ink h1,.nff-ink h2{color:${DARK.ink}!important}
.nff-muted,.nff-ink .nff-muted{color:${DARK.muted}!important}
.nff-link{color:${DARK.green}!important}
.nff-btn{background:${DARK.button}!important;
border-color:${DARK.button}!important;color:#fff!important}
.nff-logo{filter:brightness(0) invert(.92)}
}
[data-ogsc] .nff-ground{background:${DARK.ground}!important}
[data-ogsc] .nff-card{background:${DARK.card}!important}
[data-ogsc] .nff-ink{color:${DARK.ink}!important}
[data-ogsc] .nff-muted{color:${DARK.muted}!important}
[data-ogsc] .nff-link{color:${DARK.green}!important}
@media (max-width:480px){
.nff-pad{padding:20px 18px 8px!important}
.nff-btn{display:block!important;text-align:center!important}
}
</style>`;

const link = (text, url) =>
  `<a href="${escape(url)}" class="nff-link" style="color:${GREEN}">${
    escape(text)}</a>`;

// One part of a rich paragraph. A link goes only to a web address or
// a mail address, never to a script.
const richPart = ({ text, strong, em, url }) => {
  let html = escape(text);

  if (url) {
    if (!/^(https?:|mailto:)/i.test(url)) {
      throw new Error(`list mail: a link to ${url}`);
    }
    html = `<a href="${escape(url)}" class="nff-link" style="color:${
      GREEN}">${html}</a>`;
  }
  if (strong) html = `<strong>${html}</strong>`;
  if (em) html = `<em>${html}</em>`;

  return html;
};

// The blocks a list email is built from, exported for newsletters.
// Each is { text, html }, like the order emails' blocks.
export const listBlocks = {
  p: (text) => ({
    text, html: `<p style="margin:0 0 16px">${inline(text)}</p>`,
  }),
  heading: (text) => ({
    text: `\n${text.toUpperCase()}`,
    html: `<h2 style="margin:28px 0 10px;font-size:20px;line-height:1.3">${
      escape(text)}</h2>`,
  }),
  button: (text, url) => ({
    text: `${text}: ${url}`,
    html: `<p style="margin:24px 0"><a href="${escape(url)}" class="nff-btn" ` +
      `style="${BTN}padding:12px 22px;border:1px solid ${GREEN};` +
      `color:#fff;background:${GREEN}">${escape(text)}</a></p>`,
  }),
  // An image across the card, with an optional caption under it.
  image: (src, alt, caption = "") => ({
    text: `[Photo: ${alt}]${caption ? `\n${caption}` : ""}`,
    html: `<p style="margin:24px 0 ${caption ? "6px" : "24px"}"><img ` +
      `src="${escape(src)}" alt="${escape(alt)}" width="512" ` +
      `style="display:block;width:100%;max-width:512px;height:auto;` +
      `border:0;border-radius:4px"></p>${caption
        ? `<p class="nff-muted" style="margin:0 0 24px;font-size:14px;` +
        `line-height:1.5;color:${MUTED}">${inline(caption)}</p>`
        : ""}`,
  }),
  // A line with one link in it: `before`, the link, then `after`.
  linked: (before, text, url, after = "") => ({
    text: `${before}${text}: ${url}${after}`,
    html: `<p style="margin:0 0 16px">${inline(before)}${link(text, url)}${
      inline(after)}</p>`,
  }),
  // The blocks a post is sent in (#483). The post's title, above its
  // first section.
  title: (text) => ({
    text,
    html: `<h1 style="margin:0 0 20px;font-size:26px;line-height:1.25">${
      escape(text)}</h1>`,
  }),
  // A paragraph of parts, { text, strong, em, url }: the words, in the
  // marks they carry, and the address a link goes to. A link's text
  // version prints its address after it.
  rich: (parts) => ({
    text: parts.map(({ text, url }) => (url
      ? `${text} (${url.replace(/^mailto:/i, "")})`
      : text)).join(""),
    html: `<p style="margin:0 0 16px">${parts.map(richPart).join("")}</p>`,
  }),
  // A section break: three italic asterisks, centered, as the site's.
  dinkus: () => ({
    text: "* * *",
    html: `<p role="separator" style="margin:28px 0;text-align:center;` +
      `font-style:italic;letter-spacing:.4em">*&#8201;*&#8201;*</p>`,
  }),
  // The post's signature, set further from the body than paragraphs
  // are from each other: "— James and Jim".
  signature: (name) => ({
    text: `— ${name}`,
    html: `<p style="margin:32px 0 16px">— ${escape(name)}</p>`,
  }),
};

// The page around the blocks. `reason` ends "You're getting this
// because ..."; `unsubscribeUrl` is the one-click link, left out only
// for the invitation, which goes to someone not on the list.
// -> { subject, text, html }
export const listMail = (subject, {
  preview = "", hero = null, blocks = [], reason = "",
  unsubscribeUrl = null, links = {},
} = {}) => {
  const site = links.site;
  const address = `${company.address.street}, ${company.address.city}, ` +
    `${company.address.state} ${company.address.zip}`;
  const why = reason ? `You're getting this because ${reason}.` : "";
  const text = plain([
    ...(hero ? [`[Photo: ${hero.alt}]`, ""] : []),
    ...blocks.flatMap((b) => [b.text, ""]),
    "--",
    why,
    unsubscribeUrl ? `Unsubscribe in one click: ${unsubscribeUrl}` : "",
    "",
    company.name,
    address,
  ].filter((line, i, all) => line !== "" || all[i - 1] !== "").join("\n"));
  const logo = site
    ? `<p style="margin:0 0 20px;text-align:center"><img class="nff-logo" ` +
      `src="${site}/images/email/logo.png" width="280" ` +
      `alt="${escape(company.name)}" style="display:block;margin:0 auto;` +
      `width:280px;max-width:100%;height:auto;border:0"></p>`
    : header(site);
  // The preview text, hidden; the spaces after it keep the mail app
  // from filling the rest of the preview with the body.
  const pre = preview
    ? `<div style="display:none;max-height:0;overflow:hidden;` +
      `mso-hide:all">${escape(preview)}${"&#8199;&#847; ".repeat(40)}</div>`
    : "";
  const heroHtml = hero
    ? `<img src="${escape(hero.src)}" alt="${escape(hero.alt)}" ` +
      `width="560" style="display:block;width:100%;height:auto;border:0;` +
      `border-radius:5px 5px 0 0">`
    : "";
  const html = `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="format-detection" ` +
    `content="telephone=no, date=no, address=no, email=no">` +
    `<meta name="color-scheme" content="light dark">` +
    `<meta name="supported-color-schemes" content="light dark">` +
    `<title>${escape(subject)}</title>${styles()}${darkStyles}</head>` +
    `<body id="body" class="nff-ground" style="margin:0;padding:0;` +
    `background:#f6f7f6;font-family:${FONT};font-size:17px;color:${INK};` +
    `line-height:1.6">${pre}` +
    `<div class="nff-ground" style="background:#f6f7f6;padding:24px 12px">` +
    `<div style="max-width:560px;margin:0 auto">${logo}` +
    `<div class="nff-card" style="background:#fff;` +
    `border:1px solid rgba(0,0,0,.175);border-radius:6px;` +
    `box-shadow:0 2px 3px rgba(7,6,6,.2)">${heroHtml}` +
    `<div class="nff-pad nff-ink" style="padding:28px 24px 12px;` +
    `color:${INK}">${blocks.map((b) => b.html).join("")}</div></div>` +
    `<div class="nff-muted" style="margin:20px 0 0;padding:0 12px;` +
    `font-size:13px;line-height:1.6;text-align:center;color:${MUTED}">` +
    `${why ? `<p style="margin:0 0 8px">${escape(why)}</p>` : ""}` +
    `${unsubscribeUrl
      ? `<p style="margin:0 0 8px">${link("Unsubscribe", unsubscribeUrl)}` +
        " in one click.</p>"
      : ""}` +
    `<p style="margin:0">${escape(company.name)}<br>${escape(address)}` +
    `</p></div></div></div></body></html>`;

  return { subject, text, html };
};

// "July", from an ISO time, in the farm's zone.
const month = (iso) => new Date(iso).toLocaleDateString("en-US", {
  month: "long", timeZone: "America/New_York",
});

// "October 20, 2026"
const longDate = (iso) => new Date(iso).toLocaleDateString("en-US", {
  month: "long", day: "numeric", year: "numeric",
  timeZone: "America/New_York",
});

// How someone came onto the list, in plain words, from their opt-in
// event (records.mjs): "you signed up on our website". Draft (#267).
export const optInPhrase = (event) => {
  const detail = (event && event.detail) || "";

  switch (event && event.type) {
  case "website-form":
    return "you signed up on our website";
  case "checkout":
    return "you ticked the Farm News box when you placed your order";
  case "account-settings":
    return "you turned on Farm News in your account";
  case "reinvite-confirmation":
    return "you confirmed you'd like to keep hearing from us";
  case "market-sheet":
    return `you signed up on our sign-up sheet at ${
      detail || "one of our markets"} in ${month(event.at)}`;
  case "in-person":
    return `you asked us to add you when we met in person${
      detail ? ` at ${detail}` : ""}`;
  case "resend":
    return "you asked us to add you to our list";
  case "join-link":
    return "you signed up when you joined your buying group";
  default:
    return "you joined our Farm News list";
  }
};

// The contacts who were on the list before it moved to Resend: the
// market sheets and the old list's re-invite (#267).
const MIGRATED = ["market-sheet", "reinvite-confirmation"];

// Farm News: the confirmation, for a sign-up on the public form, the
// one path that confirms (#303, 2026-10-25: the checkout and settings
// boxes join at once, and the old list is imported, not asked,
// comment 6404591477). It welcomes too, and carries no unsubscribe
// and no reason line: the reader is not on the list until the click.
// The subject is James's (2026-10-25); the rest is a draft on his
// structure (#400, comments 6404615116 and 6404632787). The list
// layout is #273's.
export const newsConfirm = (email, url, {
  days = accounts.newsInviteDays, links,
} = {}) => listMail(
  "Confirm your email address for Farm News", {
    preview: "One click, and you're on the list.",
    blocks: [
      listBlocks.p("Welcome to Farm News. Please confirm your email " +
        "address to start receiving it."),
      listBlocks.button("Confirm my email address", url),
      listBlocks.p(`This link works for ${days} days. If you didn't ` +
        "sign up, you can ignore this email."),
    ],
    links,
  },
);

// Farm News: the welcome, the one email of the welcome sequence
// (#267), to everyone who comes onto the list: a sign-up here (after
// the confirmation), the checkout or settings box, or the import of
// the old list's sheets (#303). James's structure (#400, comments
// 6404632787 and 6404652710): thanks, what to expect, where to catch
// up, unsubscribe from the link in any email (never account settings:
// a sign-up has no account), the chickens-and-sheep close. How they
// opted in goes at the bottom, by the unsubscribe, from the consent
// log; those who were on the list before it moved hear why a welcome
// comes now. `unsubscribeUrl` takes them off in one click, no sign-in
// (T6c). Every line is a draft for James (Q8).
export const newsWelcome = (who, unsubscribeUrl, { links } = {}) => {
  const name = firstName(who);
  const event = currentOptIn(who);
  const phrase = optInPhrase(event);
  const migrated = !!event && MIGRATED.includes(event.type);
  const site = links && links.site;
  const b = listBlocks;
  const blocks = [
    b.p(name ? `Hi ${name},` : "Hi,"),
    b.p(`${event && event.type === "reinvite-confirmation"
      ? "Thanks for sticking with Farm News."
      : "Thanks for joining Farm News."} ` +
      "We don't take a place in your inbox lightly."),
    ...(migrated
      ? [b.p("We've moved our list to a new email provider, so this " +
        "welcome reaches you even if you've been with us for years.")]
      : []),
    b.p("Every now and then, we'll email you what's happening on the " +
      "farm: what's in stock, where to find us, and news from the " +
      "pasture. We hope it goes without saying, but we will never sell " +
      "or give out your email address."),
    ...(site
      ? [
        b.linked("In the meantime, catch up on ",
          "the news from our first year", `${site}/news/`, "."),
        b.linked("New to us? ", "Here's how we raise our birds",
          `${site}/about/`, "."),
      ]
      : []),
    ...(links && links.order
      ? [b.button("See what's in stock", links.order)]
      : []),
    b.p("You can unsubscribe any time from the link at the bottom of " +
      "any of our emails. One click and you're off."),
    b.p("Stay tuned for more pictures of chickens, sheep, and who knows " +
      "what else."),
    b.p("— James and Jim"),
  ];

  return listMail("Welcome to Farm News", {
    preview: "Thanks for joining. Here's what to expect from us.",
    blocks,
    reason: event && event.at
      ? `${phrase}${event.type === "market-sheet" ? ""
        : ` on ${longDate(event.at)}`}`
      : phrase,
    unsubscribeUrl,
    links,
  });
};

// --- To the farm ---------------------------------------------------
//
// These are the farm's notice of an order. They go to
// FARM_NOTIFICATIONS_EMAIL
// and carry the Admin link to the dashboard.

const CONTACT_WORD = { text: "prefers a text", call: "prefers a call" };

const adminUrl = (links, path) =>
  (links && links.admin ? `${links.admin}/${path}` : null);

// The dashboard doesn't show the site's orders or customers yet, so
// "View order" and "View customer" would open a list without them
// (T5b, 2026-09-28). Set true when it does, and the buttons return.
const DASHBOARD_VIEWS = false;

const customerUrl = (links, email) => (DASHBOARD_VIEWS
  ? adminUrl(links, `customers/${encodeURIComponent(email || "")}`)
  : null);

const orderAdminUrl = (links, id) => (DASHBOARD_VIEWS
  ? adminUrl(links, `orders/${encodeURIComponent(id)}`)
  : null);

const mapsUrl = (a) =>
  `https://maps.apple.com/?address=${encodeURIComponent(streetAddress(a))}`;

// To the farm, when a customer sets or changes an address outside the
// delivery area.
export const addressReview = (customer, { links } = {}) => {
  const a = customer.address || {};
  const who = customer.name || customer.email;
  const url = customerUrl(links, customer.email);
  const title = `Address to review: ${who}`;
  const blocks = [
    url
      ? {
        text: `${who} (${url}) saved an address outside the ` +
          "published delivery area.",
        html: `<p><a href="${escape(url)}" style="color:${GREEN}">${
          escape(who)}</a> saved an address outside the published ` +
          "delivery area.</p>",
      }
      : p(`${who} (${customer.email}) saved an address outside the ` +
        "published delivery area."),
    p(`Location: **${ownStars(streetAddress(a))}**`),
    button("View location in Maps", mapsUrl(a)),
    p("Approve it:"),
    command(`bin/nff address approve ${customer.email}`),
    p("Or deny it:"),
    command(`bin/nff address deny ${customer.email}`),
    adminFooter(links),
  ];

  return {
    subject: title, ...render(title, blocks, links, { tag: "Address review" }),
  };
};

const customerDetails = (order, links) => {
  const c = order.customer;
  const word = CONTACT_WORD[c.contact];
  const items = [c.name || c.email, mono(c.email)];

  if (c.phone) items.push(`${c.phone}${word ? `, ${word}` : ""}`);

  const blocks = [heading("Customer details"), tree(items)];
  const url = customerUrl(links, c.email);

  if (url) blocks.push(button("View customer", url));

  return blocks;
};

// Where it goes: the address, cooler and notes for a delivery, the
// when and where for a pickup.
const farmOrderType = (order) => {
  const f = order.fulfilment;

  if (isScheduled(f)) {
    const w = placeOf(order);

    // The customer reads "Scheduled pickup"; the farm reads which one.
    return [p(`Order type: **${orderTypeName(f)}**`), list([
      `Pickup: ${w.name}`,
      `When: ${label(f.date)}${w.window ? `, between ${
        between(w.window)}` : ""}`,
      `Where: ${w.address}`,
    ])];
  }
  if (f.method !== "delivery") return orderType(order);

  const d = f.delivery || {};
  const items = [
    `Address: ${streetAddress(d)}`,
    `Cooler: ${d.cooler || "not given"}`,
  ];

  if (d.gate) items.push(`Gate or door code: ${d.gate}`);

  const notes = instructions(order);

  if (notes) items.push(`Notes: ${notes}`);

  return [p(`Order type: **${orderTypeName(f)}**`), list(items)];
};

// How the money came, for the farm: "$55 by Visa ending 4242", "$55
// by Venmo", "$55 by Apple Pay". Cash or a check, from the CLI, name
// themselves.
const WALLETS = {
  applepay: "Apple Pay", googlepay: "Google Pay", cashapp: "Cash App Pay",
};

const onePayment = (p) => {
  const total = dollars(p.amount);
  const brand = (p.brand || "card").toLowerCase()
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());

  if (p.via === "venmo") return `${total} by Venmo`;
  // The account's balances (#471, #1029; the copy deck's A7).
  if (p.via === "credit") return `${total} from store credit`;
  if (p.via === "giftcard") return `${total} from a gift card`;
  if (WALLETS[p.method]) return `${total} by ${WALLETS[p.method]}`;
  if (p.last4) return `${total} by ${brand} ending ${p.last4}`;
  // Money the farm took in person (#181): "$55 by cash", "$55 by check".
  // A tender Square holds whose kind the record never learned (a lost
  // write found again) is "paid in person". Draft wording.
  if (p.via === "external") return `${total} paid in person`;
  if (p.via && p.via !== "square") return `${total} by ${p.via}`;

  return `${total} by card`;
};

// "a", "a and b", "a, b, and c".
const serial = (words) => (words.length > 2
  ? `${words.slice(0, -1).join(", ")}, and ${words.at(-1)}`
  : words.join(" and "));

// The payments in runs made at one moment: a checkout's money and the
// balances it spent are one run, and a change paid later another.
const byMoment = (payments) => payments.reduce((runs, pay) => {
  const last = runs.at(-1);

  if (last && pay.at && last[0].at === pay.at) {
    last.push(pay);
  } else {
    runs.push([pay]);
  }

  return runs;
}, []);

// "$42 by Visa ending 1111"; a checkout that spent balances names each
// in one list: "$20 by Visa ending 4242, $25 from a gift card, and $10
// from store credit" (#1029); an order changed after paying names
// each later payment: "$42 by Visa ending 1111, then $12 by Venmo".
export const paymentPhrase = (order) => {
  const payments = paymentsOf(order);

  // A family order (#514) has no payment and nothing due: "$0, nothing
  // to pay", as James approved (#514, 2026-11-02).
  if (!payments.length && order.totals.total === 0) {
    return "$0, nothing to pay";
  }

  return payments.length
    ? byMoment(payments).map((run) => serial(run.map(onePayment)))
      .join(", then ")
    : onePayment({ amount: order.totals.total });
};

// The pickup by the farm's own name for its place. A drop site's
// series is named "Drop site", which reads as a placeholder in a
// sentence, so it goes by its location's name, or "a drop site" (#490).
const pickupSite = (order) => {
  const o = orderOccurrence(terms, order.fulfilment);

  if (!o || o.kind !== "drop-site") return placeOf(order).name;

  const loc = terms.model.location(o.location);

  return (loc && loc.name) || "a drop site";
};

// The moment an order is placed, which is the moment it is paid.
// A line-separating or control character in typed text. A message
// keeps its line feeds, each quoted (criterion 24).
const BREAKS = /[\p{Cc}\u2028\u2029]/gu;
const MESSAGE_BREAKS = /[^\P{Cc}\n]|[\u2028\u2029]/gu;
const oneLine = (v) => (typeof v === "string" ? v.replace(BREAKS, " ") : v);

// The order with what its buyer typed for a card on one line, its
// message kept from becoming a link or a phone number (#1066).
const typedFlat = (order) => ({
  ...order,
  customer: order.customer && {
    ...order.customer, firstName: oneLine(order.customer.firstName),
    lastName: oneLine(order.customer.lastName),
    name: oneLine(order.customer.name),
  },
  lines: (order.lines || []).map((l) => (l.giftCard ? {
    ...l, giftCard: {
      ...l.giftCard, to: oneLine(l.giftCard.to),
      message: typeof l.giftCard.message === "string"
        ? typed(l.giftCard.message.replace(MESSAGE_BREAKS, " "))
        : l.giftCard.message,
    },
  } : l)),
});

export const farmOrderPlaced = (placed, { squareUrl, links } = {}) => {
  const order = typedFlat(placed);
  const title = `New order ${order.id}: ${dollars(beforeBalances(order))}, ` +
    `${isScheduled(order.fulfilment)
      ? `pickup at ${pickupSite(order)}`
      : methodName(order.fulfilment.method).toLowerCase()}`;
  const url = orderAdminUrl(links, order.id);
  const blocks = [
    ...customerDetails(order, links),
    heading("Order details"),
  ];

  if (url) blocks.push(button("View order", url));
  blocks.push(
    orderNumber(order, { copyable: true }),
    lines(order, { prices: true }),
    ...cardMessages(order),
    ...heldCards(order),
    totalsBlock(order, { farm: true }),
    ...farmOrderType(order)
  );
  blocks.push(p(`Paid: **${paymentPhrase(order)}**`));
  // A pass the farm issued (#182): which one, and what it did.
  if (order.pass) {
    blocks.push(p(`Code: **${order.pass}**, which ${order.passWaivesFee
      ? "waived the delivery fee" : "let this order under the minimum"}`));
  }
  if (squareUrl) blocks.push(button("View order in Square", squareUrl));
  blocks.push(adminFooter(links));

  return {
    subject: title, ...render(title, blocks, links, { tag: "New order" }),
  };
};

// The customer changed what is in a paid order, or how they get it,
// from their account page. `before` is the edit's record of the order
// as it was; `difference` what they paid more (or got back, below 0).
export const farmOrderChanged = (order, {
  before, difference = 0, links,
} = {}) => {
  const c = order.customer;
  const title = `Order changed: ${order.id}, now ${
    dollars(order.totals.total)}`;
  const url = orderAdminUrl(links, order.id);
  const blocks = [
    p(`${c.name || c.email} changed order ${order.id}.`),
    ...(before ? removedGroup(order, before) : []),
    heading("Now"),
    lines(order, { prices: true }),
    totalsBlock(order, { farm: true }),
    ...farmOrderType(order),
  ];

  if (before) {
    blocks.push(
      heading("Before"),
      lines({ lines: before.lines }, { prices: true }),
      p(`Total ${dollars(before.totals.total)}, ${
        methodName(before.method).toLowerCase()}`)
    );
  }
  if (difference > 0) {
    blocks.push(p(`They paid **${dollars(difference)} more**.`));
  } else if (difference < 0) {
    blocks.push(p(`**${dollars(-difference)} refunded** to them.`));
  }
  blocks.push(p(`Paid: **${paymentPhrase(order)}**`));
  if (url) blocks.push(button("View order", url));
  blocks.push(adminFooter(links));

  return {
    subject: title,
    ...render(title, blocks, links, { tag: "Order changed" }),
  };
};

// Someone changed a website order in Square itself (#293). The site's
// record is untouched and is what the packing slips print from, so the
// farm is told what differs. A draft; the words are James's.
export const farmSquareChanged = (order, {
  changes = [], printed = false, links, squareUrl,
} = {}) => {
  const title = `Changed in Square: ${order.id}`;
  const url = orderAdminUrl(links, order.id);
  const blocks = [
    p(`Order ${order.id} was changed in Square, not on the site. The ` +
      "site's record has not changed, and the packing slips print from it."),
    heading("What differs"),
    ...changes.map((c) => p(`- ${c}`)),
    p(printed
      ? "**A slip for this order has already printed.** It does not show " +
        "this change, and no revision sheet will be made for it."
      : "No slip has printed for this order yet, so the slip will show " +
        "the site's record, not Square's."),
    p("Make the change on the site with `bin/nff orders`, or put Square " +
      "back. Nobody was charged or refunded."),
  ];

  if (url) blocks.push(button("View order", url));
  if (squareUrl) blocks.push(button("View order in Square", squareUrl));
  blocks.push(adminFooter(links));

  return {
    subject: title,
    ...render(title, blocks, links, { tag: "Changed in Square" }),
  };
};

// The customer moved an on-farm order to another time the schedule
// offers, from their account page. Booked as it stands (W11d); the
// farm only hears of it.
export const farmPickupChanged = (order, { links, before = null } = {}) => {
  const c = order.customer;
  const title = `Pickup moved: ${order.id}`;
  const url = orderAdminUrl(links, order.id);
  const scheduled = (x) => isScheduled(x);
  const moved = before && scheduled(before) && scheduled(order.fulfilment);
  const at = (f) => {
    const w = placeOf({ fulfilment: f });

    return `${w.name}, ${w.address}, ${label(f.date)}${
      w.window ? `, ${w.window}` : ""}`;
  };
  const blocks = moved
    ? [
      p(`${c.name || c.email} moved order ${order.id} to another scheduled ` +
        "pickup."),
      p(`Was: **${at(before)}**`),
      p(`Now: **${at(order.fulfilment)}**`),
    ]
    : [
      p(`${c.name || c.email} moved order ${order.id} to a new pickup ` +
        "time."),
      p(`Now: **${windowPhrase(order)}**`),
    ];

  if (url) blocks.push(button("View order", url));
  blocks.push(adminFooter(links));

  return {
    subject: title,
    ...render(title, blocks, links, { tag: "Pickup moved" }),
  };
};

// A customer's own words, set off with the brand green.
const quote = (text) => ({
  text: `\n${text}\n`,
  html: `<blockquote style="margin:16px 0;padding:8px 16px;` +
    `border-left:3px solid ${GREEN};white-space:pre-wrap">${
      escape(text)}</blockquote>`,
});

// Someone else's words with every line marked as theirs, "> " in the
// text, so none of them passes for a line of ours (#1029, step 4).
const quoted = (text) => ({
  text: String(text).split("\n").map((l) => `> ${l}`).join("\n"),
  html: quote(text).html,
});

// A message from the contact page. Reply-to is the writer, so the
// farm answers by replying. `order` says whether the order number
// given belongs to the writer's email: true, false, or null for none.
export const farmContactMessage = (message, { order = null, links } = {}) => {
  const title = `Message from ${message.name}${
    message.orderId ? ` about ${message.orderId}` : ""}`;
  const about = message.orderId
    ? [{
      text: `Order ${message.orderId}${order
        ? ", placed with this email address"
        : ": no order by that number with this email address"}`,
      html: `Order ${mono(message.orderId).html}${order
        ? ", placed with this email address"
        : ": no order by that number with this email address"}`,
    }]
    : [];
  const blocks = [
    p(`${message.name} wrote from the contact page. Reply to this ` +
      "email to answer them."),
    tree([mono(message.email), ...about]),
    quote(message.message),
  ];
  const url = order ? orderAdminUrl(links, message.orderId) : null;

  if (url) blocks.push(button("View order", url));
  blocks.push(adminFooter(links));

  return {
    subject: title,
    ...render(title, blocks, links, { tag: "Message from the website" }),
  };
};

// The account page's notices to the farm, on the same card as the
// rest. `links` gives them their Admin link (and, once the dashboard
// shows them, the View order and View customer buttons).

// The kinds of place named as a common noun, which take "the": "the
// North Scituate drop site", "the Thanksgiving Prep pop-up". A market
// or a group's round is a proper name and takes none.
const COMMON_PLACES = new Set(["drop-site", "pop-up"]);

// The fulfillment by the farm's name for the place, the packing
// email's (#790): "pickup at the farm", "pickup at Pawtucket Farmers
// Market", "delivery". An occurrence gone from the data reads by its
// id, "pickup ZZZZ-261121", since its place can't be known.
const placeFor = (f) => {
  if (f.method === "onfarm") return "pickup at the farm";
  if (!isScheduled(f)) return methodName(f.method).toLowerCase();

  const o = orderOccurrence(terms, f);

  if (!o) return f.occurrence ? `pickup ${f.occurrence}` : "pickup";

  const the = COMMON_PLACES.has(o.kind) ? "the " : "";

  return `pickup at ${the}${packingGroup(f).place}`;
};

// "delivery on Thursday, October 8", "pickup at the farm on ...".
const methodOn = (f) => `${placeFor(f)} on ${label(f.date)}`;

const farmCard = (title, tag, blocks, links, { orderId, customer } = {}) => {
  const order = orderId ? orderAdminUrl(links, orderId) : null;
  const who = customer ? customerUrl(links, customer) : null;

  if (order) blocks.push(button("View order", order));
  if (who) blocks.push(button("View customer", who, { outline: true }));
  blocks.push(adminFooter(links));

  return { subject: title, ...render(title, blocks, links, { tag }) };
};

// A customer cancelled a paid order; the farm refunds it by hand.
export const farmRefundNeeded = (order, customer, { links } = {}) => {
  const who = customer.name || customer.email;

  return farmCard(
    `Refund needed: ${order.id} canceled by ${customer.email}`,
    "Refund needed",
    [
      p(`${who} canceled paid order ${order.id}, ${
        methodOn(order.fulfilment)}. Refund it and close it:`),
      command(`bin/nff orders cancel ${order.id}`),
    ],
    links, { orderId: order.id }
  );
};

// Products the catalog marks archived while stock shows them on hand
// (#267): hidden everywhere, so nobody can buy what came in. `items`
// is [{ sku, name, count }], count null when the SKU is in stock by
// its catalog flag and not counted. Also a section of the morning
// report, until each is resolved.
const archivedRows = (items) => table(["Product", "SKU", "On hand"],
  items.map((i) => [i.name, mono(i.sku),
    i.count === null ? "in stock, not counted" : String(i.count)]),
  { align: ["left", "left", "right"] });
const archivedFix = () => [
  p("If it's back on sale, change its restock type in data/catalog.json " +
    "and deploy. If not, zero its count:"),
  command("bin/nff stock set <sku> 0"),
];

export const farmArchivedInStock = (items, { links } = {}) => farmCard(
  items.length === 1
    ? `Hidden but in stock: ${items[0].name}`
    : `Hidden but in stock: ${items.length} products`,
  "Stock check",
  [
    p("Each product below is archived in the catalog, so no customer " +
      "can see or buy it, but stock shows it on hand:"),
    archivedRows(items),
    ...archivedFix(),
  ],
  links
);

// A customer's cancel, refunded on the spot (T1d): nothing to run,
// only an order not to pack.
export const farmOrderCancelled = (order, customer, { links } = {}) => {
  const who = customer.name || customer.email;
  const back = (order.refunds || [])
    .filter((r) => r.source === "customer")
    .reduce((s, r) => s + (r.amount || 0), 0);

  return farmCard(
    `Canceled: ${order.id} by ${customer.email}`,
    "Order canceled",
    [
      p(`${who} canceled paid order ${order.id}, ${
        methodOn(order.fulfilment)}. ${back
        ? `We refunded ${dollars(back)} automatically, so there's ` +
          "nothing to run."
        : "Nothing was left to refund."} Don't pack it.`),
    ],
    links, { orderId: order.id }
  );
};

// A paid order refunded in full in Square or PayPal, not through the
// CLI, and so closed here on its own (#775). `where` is "Square" or
// "PayPal". Draft wording.
export const farmRefundedClosed = (order, {
  where, links, voided = [],
} = {}) =>
  farmCard(`Canceled: ${order.id}, refunded in full`, "Order canceled", [
    p(`Order ${order.id}, ${methodOn(order.fulfilment)}, was refunded in ` +
      `full in ${where} without being canceled, so the site canceled it. Its ` +
      "stock is back and it is off the pickup and delivery lists. The " +
      "customer was not emailed. Don't pack it."),
    ...(voided.length ? [p(cardsVoidedLine(voided))] : []),
  ], links, { orderId: order.id });

// "Nobody had used gift card No. 2026-001 ($50), so the site voided
// it." `voided` is [{ card, cents }] (#1029, step 4). Draft.
const cardsVoidedLine = (voided) => `Nobody had used ${voided
  .map((v) => `gift card No. ${v.card} (${dollars(v.cents)})`)
  .join(" or ")}, so the site voided ${voided.length > 1 ? "them" : "it"}.${
  voided.filter((v) => v.short > 0).map(shortLine).join("")}`;

// What a refund left a voided card short, and the command that makes
// it good (criterion 30). Draft.
const shortLine = (v) => ` The refund returned ${dollars(v.cents
  - v.short)} of gift card No. ${v.card}, so its holder is short ` +
  `${dollars(v.short)}. To make that good, issue them a card: bin/nff ` +
  `giftcards issue --amount ${v.short / 100} --to ${v.to}`;

// A refund made in Square's dashboard reached the value of an order's
// gift cards, and the site voided each one nobody had used (#1029,
// step 4). Draft.
export const farmCardsVoided = (order, { where, links, voided } = {}) =>
  farmCard(`Gift cards voided: ${order.id}`, "Gift cards voided", [
    p(`A refund of order ${order.id} in ${where} gave back money for its ` +
      `gift cards. ${cardsVoidedLine(voided)}`),
  ], links, { orderId: order.id });

// A customer's change saved here but not in Square.
export const farmSquareOutOfSync = (order, customer, { links } = {}) =>
  farmCard(`Square out of sync: ${order.id}`, "Square out of sync", [
    p(`${customer.name || customer.email} changed order ${order.id}, but ` +
      "Square could not be updated. Check the fulfillment in Square: " +
      `${methodOn(order.fulfilment)}.`),
  ], links, { orderId: order.id });

// A fulfilled order Square could not be told about (#328): it stays
// open in Square until someone completes it there.
export const farmSquareNotCompleted = (order, { links } = {}) =>
  farmCard(`Square still open: ${order.id}`, "Square still open", [
    p(`Order ${order.id} is fulfilled here, but Square could not be ` +
      "told, so it is still open there. Complete it in Square: " +
      `${methodOn(order.fulfilment)}.`),
  ], links, { orderId: order.id });

// A return or problem report; `entry` is the request as recorded, its
// items by SKU, named here by the order's lines.
export const farmReturnRequest = (order, customer, entry, {
  links,
} = {}) => {
  const who = customer.name || customer.email;
  const named = (sku) => ((order.lines || []).find((l) => l.sku === sku)
    || { sku, label: sku });
  const items = entry.skus.map(named).map(lineLabel);

  return farmCard(
    `Return request: ${order.id} from ${customer.email}`,
    "Return request",
    [
      p(`${who} asked about a return on order ${order.id}.`),
      quote(entry.reason),
      p(`Items: ${items.join(", ") || "not specified"}`),
      p("Settle it with:"),
      command(`bin/nff returns resolve ${order.id} ${entry.id}`),
    ],
    links, { orderId: order.id }
  );
};

// A message from the account page, with the customer's details.
// Reply-to is the customer, so the farm answers by replying.
export const farmSupport = (customer, { subject, message, orderId }, {
  links,
} = {}) => {
  const who = customer.name || customer.email;
  const about = [mono(customer.email)];

  if (customer.phone) about.push(customer.phone);
  if (orderId) {
    about.push({
      text: `Order ${orderId}`, html: `Order ${mono(orderId).html}`,
    });
  }

  return farmCard(
    `Support: ${subject || "(no subject)"} from ${customer.email}`,
    "Support",
    [
      p(`${who} wrote from their account page. Reply to this email to ` +
        "answer them."),
      tree(about),
      quote(message),
    ],
    links, { orderId, customer: customer.email }
  );
};

// --- Monitoring ----------------------------------------------------

const when = (iso) => (iso ? `${iso.replace("T", " ").slice(0, 16)} UTC`
  : "never");

// A guide with `<group>` filled in from the alert's group, when it
// names one.
const forGroup = (guide, group) => {
  if (!guide || typeof group !== "string") return guide;

  const fill = (text) => text.replaceAll("<group>", group);

  return {
    ...guide, means: fill(guide.means), action: fill(guide.action),
    ...(guide.steps ? { steps: guide.steps.map(fill) } : {}),
  };
};

// A failure on the critical path, one per kind per hour unless `held`
// is false or names what the hour holds instead ("for this job and
// key"), with the runbook's entry for it in the body.
export const farmAlert = (kind, detail = {}, {
  at, links, held = true,
} = {}) => {
  const title = `Site alert: ${kind}`;
  const guide = forGroup(guideFor(kind), detail.group);
  const rows = Object.entries(detail)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => [k, ownStars(typeof v === "string" ? v
      : JSON.stringify(v))]);
  const blocks = [
    p(`**${kind}** at ${when(at ? at.toISOString() : null)}.${
      held ? ` Further alerts ${held === true ? "of this kind" : held} are ` +
        "held for an hour." : ""}`),
  ];

  if (rows.length) blocks.push(table(["Field", "Value"], rows));
  if (guide) {
    blocks.push(
      heading("What this means"),
      p(guide.means),
      heading("What to do"),
      p(guide.action)
    );
    if (guide.steps) blocks.push(numbered(guide.steps));
  } else {
    blocks.push(p("This alert has no entry in the runbook yet."));
  }
  blocks.push(
    button("Open the runbook", RUNBOOK_ALERTS, { outline: true }),
    adminFooter(links)
  );

  return {
    subject: title, ...render(title, blocks, links, { tag: "Site alert" }),
  };
};

// The one message to ESCALATED_NOTIFICATIONS_EMAIL, in plain words
// for someone who is not technical (a draft; the words are James's).
export const escalation = ({ at, links, maintenanceOn } = {}) => {
  const title = "Please switch on the order pause";
  const blocks = [
    p("James hasn't responded to an urgent problem with online " +
      "orders: some payments may be going through without an order " +
      "being saved."),
    p("To stop more orders from coming in until James can look, " +
      "switch on maintenance mode with the button below. Customers " +
      "will see a short notice that the site is under maintenance."),
  ];

  if (maintenanceOn) {
    blocks.push(button("Switch on maintenance mode", maintenanceOn));
  }
  // A plain line: `row` makes each pair a link, and a time is no URL.
  const sent = when(at ? at.toISOString() : null);

  blocks.push({
    text: `\nSent: ${sent}`,
    html: `<p style="margin:24px 0 0">Sent: ${escape(sent)}</p>`,
  });

  return {
    subject: title, ...render(title, blocks, links, { tag: "Urgent" }),
  };
};

// Maintenance mode flipped, to the developer on every flip.
export const maintenanceFlipped = (on, {
  by, at, links, context,
} = {}) => {
  const title = `Maintenance mode is ${on ? "ON" : "OFF"}`
    + `${context && context !== "production" ? ` (${context})` : ""}`;
  const blocks = [
    p(on
      ? "Ordering, checkout, sign-in, and the account area are closed. " +
        "Customers see the maintenance message, and nothing they submit " +
        "goes through. Payments and webhooks already under way still " +
        "finish."
      : "Ordering, sign-in, and the account area are open again."),
    table(["Field", "Value"], [
      ["Flipped by", by || "unknown"],
      ["At", when(at ? at.toISOString() : null)],
    ]),
    adminFooter(links),
  ];

  return {
    subject: title, ...render(title, blocks, links, { tag: "Maintenance" }),
  };
};

// Every customer session ended at once, to the developer. A run that
// nobody meant is the thing this email exists to reveal.
export const sessionsEnded = ({ count, by, at, context } = {}) => {
  const title = `Every session was ended${
    context && context !== "production" ? ` (${context})` : ""}`;
  const blocks = [
    p("Every customer is signed out. Each signs in again by magic " +
      "link. If you did not run this, treat it as an incident " +
      "(docs/secrets.md)."),
    table(["Field", "Value"], [
      ["Sessions ended", String(count)],
      ["Run by", by || "unknown"],
      ["At", when(at ? at.toISOString() : null)],
    ]),
  ];

  return {
    subject: title, ...render(title, blocks, undefined, { tag: "Security" }),
  };
};

// `bin/nff mail test-dev`: one message through the path the developer's
// notices take, to prove the address is live.
export const devMailTest = ({ at, context } = {}) => {
  const title = `Developer notices test${
    context && context !== "production" ? ` (${context})` : ""}`;
  const blocks = [
    p("This is a test of the address that receives deploy-failed, " +
      "alert, and rotation notices. Nothing is wrong. If you can read " +
      "this, those notices will reach you."),
    table(["Field", "Value"], [
      ["Context", context || "unknown"],
      ["At", when(at ? at.toISOString() : null)],
    ]),
  ];

  return {
    subject: title, ...render(title, blocks, undefined, { tag: "Test" }),
  };
};

// The yearly secret rotation, to the developer: Dec 1, then weekly
// while the rotation log shows something not yet rotated this window.
// `final` is the loud one in the last week of December.
// `pending`: rotations whose old credential is still to be revoked
// (lib/rotation.mjs, pendingRevocations).
export const rotationReminder = ({
  due = [], pending = [], start, final = false, logFound = true, links,
} = {}) => {
  const year = Number(start.slice(0, 4));
  const revokeOnly = !due.length && pending.length && logFound;
  let title = `Secrets are due for rotation: Dec 1 to Jan 1, ${year + 1}`;

  if (final) {
    title = `FINAL REMINDER: rotate the secrets by Jan 1, ${year + 1}`;
  } else if (revokeOnly) {
    title = "Old credentials are waiting to be revoked";
  }
  let intro = "**Every secret rotates between Dec 1 and Jan 1.** " +
    "Tokens that can expire are set to expire Jan 31. Log each rotation " +
    "in docs/rotation-log.md as you go. This reminder repeats weekly " +
    "for what the log still shows as due.";

  if (final) {
    intro = "**The window closes in days.** Everything below is still " +
      "unrotated in the log. Rotate it now, in the quiet hour " +
      "docs/secrets.md names, and log each rotation.";
  } else if (revokeOnly) {
    intro = "**Every secret is rotated, but the old credentials below are " +
      "still valid.** Revoke each at its vendor by the date shown, then " +
      "log it as revoked in docs/rotation-log.md. This reminder repeats " +
      "weekly until the log shows them all revoked.";
  }

  const blocks = [p(intro)];

  if (!logFound) {
    blocks.push(p("docs/rotation-log.md was not found, so the list " +
      "below is empty. Work from the table in docs/secrets.md."));
  }
  if (due.length) {
    blocks.push(
      heading("Last rotated before Dec 1"),
      table(["Secret", "Environment", "Last rotated", "Why"],
        due.map((e) => [e.name, e.environment, e.date, e.reason]))
    );
  } else if (!pending.length) {
    blocks.push(p("The log lists nothing as rotated yet. Check " +
      "docs/secrets.md for the full set."));
  }
  if (pending.length) {
    blocks.push(
      heading("Old credentials still to revoke"),
      p("Each was rotated and its replacement is live. The old one " +
        "stays valid for 31 days, or until its Jan 31 expiry if that " +
        "comes first. Revoke it at the vendor, then add a `revoked` " +
        "line for it to docs/rotation-log.md."),
      table(["Secret", "Environment", "Rotated", "Revoke by"],
        pending.map((e) => [e.name, e.environment, e.date,
          e.overdue ? `${e.by} (overdue)` : e.by]))
    );
  }
  blocks.push(
    p("Ping URLs, ids, and the build hook rotate only on a leak: skip " +
      "them. The Square token rotates under maintenance mode."),
    adminFooter(links)
  );

  return {
    subject: title,
    ...render(title, blocks, links, { tag: "Rotation" }),
  };
};

// At 8:00: the site's vital signs for the last day, then whatever
// waits on the farm. The jobs send it only on a morning
// `morningReportNeeded` says has something to show (#697, 2026-11-21;
// it went every morning before, so that its absence was a signal).
// Each vital sign: the figure, and whether a healthy day looks like
// this. GOOD is within limits, BAD outside them, PLAIN a number with
// no limits, just worth knowing.
const GOOD = "🐣";
const BAD = "🙈";
const PLAIN = "🫥";
const within = (ok) => (ok ? GOOD : BAD);
// Under the table, set off from it by a blank line in text.
const legend = p(`${GOOD} within healthy limits, ${BAD} outside limits ` +
  `and worth looking into, ${PLAIN} a number with no limits but worth ` +
  "knowing");
const key = { ...legend, text: `\n${legend.text}` };
const VITALS = [
  ["placed", "Orders placed", () => PLAIN],
  ["paidByCard", "Paid by card or a wallet", () => PLAIN],
  ["paidByVenmo", "Paid by Venmo", () => PLAIN],
  ["declined", "Payments declined", (s) => within(s.declined <= 3)],
  ["cancelled", "Canceled by a customer or the farm", () => PLAIN],
  ["refunded", "Refunded", () => PLAIN],
  ["open", "Open orders, paid and not yet fulfilled", () => PLAIN],
  ["mailFailures", "Emails that could not be sent",
    (s) => within(s.mailFailures === 0)],
  ["runs", "Jobs runs (one every 15 minutes is 96)",
    (s) => within(s.runs >= 90)],
  ["jobErrors", "Jobs errors", (s) => within(s.jobErrors === 0)],
  ["invariants", "Invariant violations", (s) => within(s.invariants === 0)],
];

export const age = (iso, now) => {
  const hours = Math.round((now.getTime() - Date.parse(iso)) / 3_600_000);

  return hours < 1 ? "under an hour" : hours < 48 ? `${hours} h`
    : `${Math.round(hours / 24)} days`;
};

// The most messages the morning report lists; the rest are counted,
// and `bin/nff messages` lists them all (#167, security review).
const MESSAGES_SHOWN = 30;

// The schedule offers no windows, or stops short of where it must
// reach. `schedule`: { last, until }, or null when it is not checked.
const scheduleShort = (schedule) =>
  !!schedule && (!schedule.last || schedule.last < schedule.until);

// Whether a morning has anything for the farm: a vital sign outside
// its healthy limits, or something that waits on the farm (a section
// of the report below: a short schedule, reminders, archived items in
// stock, what the Square sweep found, pickups to confirm, unanswered
// messages). On a calm morning no report goes (#697, 2026-11-21).
// Takes what `farmMorningReport` takes.
export const morningReportNeeded = (stats, pickups, {
  schedule = null, archived = [], messages = [], square = null,
  reminders = [],
} = {}) =>
  VITALS.some(([, , judge]) => judge(stats) === BAD)
  || scheduleShort(schedule)
  || reminders.length > 0
  || archived.length > 0
  || !!(square && (square.open || square.profiles))
  || pickups.length > 0
  || messages.length > 0;

export const farmMorningReport = (stats, pickups, {
  date, links, now = clock(), schedule = null, archived = [], messages = [],
  square = null, reminders = [],
} = {}) => {
  const title = `Morning report: ${label(date)}`;
  const blocks = [
    heading("Vital signs: the last 24 hours"),
    table(["", "Last 24 h", ""],
      VITALS.map(([key, name, judge]) => [name, String(stats[key]),
        judge(stats)]),
      { align: ["left", "right", "center"] }),
    key,
  ];

  // The schedule running short is the farm's to fix, before the
  // next deploy fails on it (W11d). `schedule`: { last, until }.
  if (scheduleShort(schedule)) {
    blocks.push(
      heading("Pickup schedule"),
      p(`**${schedule.last
        ? `The pickup schedule's last window is on ${
          label(schedule.last)}. It must reach the week of ${
          label(schedule.until)}.`
        : "The pickup schedule offers no windows."}**`),
      p("Add windows and deploy, or the next deploy fails:"),
      command("bin/nff schedule set <file>")
    );
  }
  // Dated reminders for the farm (lib/reminders.mjs).
  if (reminders.length) {
    blocks.push(heading("Reminders"), ...reminders.map((r) => p(r)));
  }
  // Until the flag is flipped or the stock zeroed (#267).
  if (archived.length) {
    blocks.push(
      heading("Hidden but in stock"),
      p("Each product below is archived in the catalog, so no customer " +
        "can see or buy it, but stock shows it on hand:"),
      archivedRows(archived),
      ...archivedFix()
    );
  }
  // What the day's Square sweep found (#241). James's heading and the
  // copy lane's approved lines; the paused line is a draft. `open`
  // counts every order found, the cancelled ones among them; `paused`,
  // the Square deletion kill switch is set.
  const done = (n, verb) => (n
    ? `, and ${n} ${n === 1 ? "was" : "were"} ${verb}` : "");
  if (square && square.open) {
    const found = `${square.open} order${square.open === 1 ? "" : "s"}`;
    const left = square.open - square.cancelled;
    const all = square.open === 1 ? "it" : "them";
    const lead = `${square.open === 1 ? "A failed payment" : "Failed payments"
    } left ${found} open in Square`;
    const still = `${left} ${left === 1 ? "is" : "are"} still open`;
    let text = `${lead}. To see ${all}:`;

    if (square.cancelled && left) {
      text = `${lead}. The sweep canceled ${square.cancelled}, and ${still}. ` +
        "To see them:";
    } else if (square.cancelled) {
      text = `${lead}, and the sweep canceled ${all}. To see ${all}:`;
    }
    if (square.paused) {
      text = `${lead}. The Square deletion kill switch is set, so the ` +
        `sweep cancels nothing. To see ${all}:`;
    }
    blocks.push(
      heading("Square sweep: open orders from failed payments"),
      p(text),
      command("bin/nff jobs square")
    );
  }
  // The profiles failed checkouts made (#236). The heading is a draft,
  // after James's for the orders.
  if (square && square.profiles) {
    const foundProfiles = `${square.profiles} customer profile${
      square.profiles === 1 ? "" : "s"}`;
    const allProfiles = square.profiles === 1 ? "it" : "them";

    const madeLead = `Checkouts whose payment never went through made ${
      foundProfiles} in Square`;

    blocks.push(
      heading("Square sweep: customer profiles from failed payments"),
      p(square.paused
        ? `${madeLead}. The Square deletion kill switch is set, so the ` +
          `sweep deletes nothing. To see ${allProfiles}:`
        : `${madeLead}${done(square.deleted, "deleted")}. To see ${
          allProfiles}:`),
      command("bin/nff jobs customers")
    );
  }
  if (pickups.length) {
    blocks.push(
      heading("Pickups waiting on the customer"),
      p("We couldn't keep these pickup times and the customer hasn't " +
        "chosen another yet, oldest order first."),
      table(["Order", "Customer", "Was", "Waiting"],
        pickups.slice().sort((a, b) => (a.submittedAt < b.submittedAt
          ? -1 : 1)).map((o) => [
          mono(o.id),
          o.customer.name || o.customer.email,
          windowPhrase(o),
          age(o.question.openedAt || o.submittedAt, now),
        ]))
    );
  } else {
    blocks.push(p("No pickups waiting on the customer."));
  }
  // Every message not yet marked answered, every morning until it is
  // (#167). `messages`: admin's listMessages, oldest first.
  if (messages.length) {
    blocks.push(
      heading("Messages waiting on an answer"),
      p("From the contact page and the account page's help form, oldest " +
        "first. Once you've answered one, mark it:"),
      command("bin/nff messages done <id>"),
      table(["Message", "From", "Order", "Waiting"],
        messages.slice(0, MESSAGES_SHOWN).map((m) => [
          mono(m.id),
          m.name || m.email,
          m.orderId ? `${m.orderId}${m.order === false
            ? " (not their order)" : ""}` : "",
          age(m.at, now),
        ]))
    );
    if (messages.length > MESSAGES_SHOWN) {
      blocks.push(p(`And ${messages.length - MESSAGES_SHOWN} more. To see `
        + "every one:"), command("bin/nff messages"));
    }
  } else {
    blocks.push(p("No messages waiting on an answer."));
  }
  blocks.push(adminFooter(links));

  return {
    subject: title, ...render(title, blocks, links, { tag: "Morning report" }),
  };
};

// Every evening at 6:00: every order due tomorrow, by method, with
// what the driver or the packer needs. The manifest the farm would
// otherwise rebuild if anything broke overnight. The jobs send none
// when nothing is due (#697; 2026-11-21: this said "Sent even when
// empty").
export const farmTomorrow = (orders, { date, links } = {}) => {
  const day = label(date);
  const title = `Tomorrow, ${day}: ${orders.length} order${
    orders.length === 1 ? "" : "s"}`;
  const by = (method) => orders.filter((o) => o.fulfilment.method === method);
  const deliveries = by("delivery");
  const scheduled = orders.filter((o) => isScheduled(o.fulfilment));
  const farm = by("onfarm");
  const blocks = [];
  const who = (o) => `${o.customer.name || o.customer.email}${
    o.customer.phone ? `, ${o.customer.phone}` : ""}`;
  const pack = (o) => ({
    text: "Pack:", children: o.lines.map((l) => `${l.qty} × ${lineLabel(l)}`),
  });
  // An order the farm made for a customer who pays later (#181) is
  // UNPAID with what is due; a delivery from the invoice era was
  // abandoned at the Wednesday cutoff if unpaid, so one on this list
  // means that step did not happen.
  const state = (o) => (o.status === "paid" ? "paid"
    : o.status === "unpaid"
      ? `UNPAID, ${dollars(dueOn(o))} due`
      : o.fulfilment.method === "delivery"
        ? "**UNPAID, past the cutoff: it should have been canceled. " +
          "Check it before loading**"
        : "UNPAID");

  if (!orders.length) {
    blocks.push(p(`Nothing due ${day}.`));
  }
  if (deliveries.length) {
    blocks.push(heading(`Deliveries (${deliveries.length})`));
    for (const o of deliveries) {
      const d = o.fulfilment.delivery || {};
      const items = [
        `Address: ${streetAddress(d)}`,
        `Cooler: ${d.cooler || "not given"}`,
      ];

      if (d.gate) items.push(`Gate or door code: ${d.gate}`);
      if (instructions(o)) items.push(`Notes: ${instructions(o)}`);
      items.push(pack(o));
      blocks.push(p(`**${o.id}**, ${who(o)}, ${state(o)}`), tree(items));
    }
  }
  // One heading for each occurrence: the series' name, the day, the
  // place and the hours, earliest hours first.
  const spot = (o) => placeOf(o).occurrence || placeOf(o).place;
  const start = (o) => (orderOccurrence(terms, o.fulfilment) || {}).opens
    || "";
  const early = [...scheduled].sort((x, y) =>
    start(x).localeCompare(start(y)) || spot(x).localeCompare(spot(y)));

  for (const id of new Set(early.map(spot))) {
    const here = scheduled.filter((o) => spot(o) === id);

    blocks.push(heading(`${occasion(here[0])} (${here.length})`));
    for (const o of here) {
      blocks.push(p(`**${o.id}**, ${who(o)}, ${state(o)}`), tree([pack(o)]));
    }
  }
  if (farm.length) {
    blocks.push(heading(`On-farm pickups (${farm.length})`));
    for (const o of farm) {
      blocks.push(p(`**${o.id}**, ${who(o)}, ${pickupWindow(o)}, ${
        state(o)}`),
      tree([pack(o)]));
    }
  }
  blocks.push(adminFooter(links));

  return {
    subject: title, ...render(title, blocks, links, { tag: "Tomorrow" }),
  };
};

// What a report groups under: "Foster Farmers’ Market,
// Sunday, October 25, Shady Acres Diner, 164 Danielson Pike, Foster,
// 9:00 AM – 1:00 PM". The farm's own name for the series, never the
// customer's "Scheduled pickup".
const occasion = (order) => {
  const w = placeOf(order);

  return [w.name, label(order.fulfilment.date), w.address, w.window]
    .filter(Boolean).join(", ");
};

// The packing slips (#292, #694, lib/packing.mjs): one email per kind
// of fulfillment (on-farm pickups; market/drop site pickups;
// deliveries), at 3 PM the day before and at 6 AM the day itself, with
// its one PDF attached. The subjects and bodies are James's words
// (#694, his revision of 2026-11-20, with his wording decisions of
// 2026-11-21 on #701: "for" in every subject, "on" before the day in
// every body, no colon after a count).
//
// A place's count: "1 slip", "2 slips".
const slipCount = (n) => (n === 1 ? "1 slip" : `${n} slips`);

// At 6 AM each order says why it is in the packet. A slip printed at
// 3 PM and sent again unchanged has no mark (it is never late).
const LATE_MARK = { new: "new", changed: "changed", cancelled: "canceled" };

// "Lee Marchetti (NFF-2611-DS7A)": the customer's name, then the order
// number; a canceled order whose record is gone has only its number.
const packetOrder = (e, late) => {
  const who = e.order.customer && e.order.customer.name;
  const mark = late && LATE_MARK[e.kind];

  return `${who ? `${who} (${e.order.id})` : e.order.id}${
    mark ? ` **(${mark})**` : ""}`;
};

// The entries by place, in the order they come. -> [{ place, entries }].
const placesOf = (entries) => {
  const places = new Map();

  for (const e of entries) {
    const { key, place } = packingGroup(e.order.fulfilment);

    if (!places.has(key)) places.set(key, { place, entries: [] });
    places.get(key).entries.push(e);
  }

  return [...places.values()];
};

// One kind's packing slips for `day`, each place with its count and
// its orders under it. The 3 PM packet the day before passes `at`, its
// own time ("3 PM"), and `next`, the morning's ("6 AM"); the morning's
// passes `late`, and each order is marked new, changed or canceled.
// `kind` defaults to the first entry's, and `places` to the entries
// by their own place; lib/packing.mjs passes its own, so an order
// moved off the day is listed where its old slip sits.
export const farmPackingSlips = (entries, {
  day, kind = null, places = null, late = false, at = "3 PM", next = "6 AM",
  links,
} = {}) => {
  const k = kind || packingKind(entries[0].order.fulfilment);
  const when = shortDay(day);
  const title = late
    ? `Packing slips — new since yesterday: ${k.noun} for ${when}`
    : `Packing slips: ${k.noun} for ${when}`;
  const what = late ? "**new, changed, or canceled** packing slips"
    : "packing slips";

  return {
    subject: title,
    ...render(title, [
      p(`Print the attached PDF, which contains ${what} for all ${
        k.orders} orders on ${when}.`),
      late ? null : p("Any new orders, changes to existing orders, or " +
        `order cancellations received after ${at} today will be resent ` +
        `tomorrow morning at ${next}.`),
      heading("Included in this packet"),
      tree((places || placesOf(entries)).map((g) => ({
        text: `**${g.place}: ${slipCount(g.entries.length)}**`,
        children: g.entries.map((e) => packetOrder(e, late)),
      }))),
      adminFooter(links),
    ].filter(Boolean), links, { tag: "Packing slips" }),
  };
};

// An order due today that changed after its slip was printed. The
// sheets are attached. Wording is a draft.
export const farmChangedAfterPrint = (entry, { date, links } = {}) => {
  const id = entry.order.id;
  const cancelled = entry.kind === "cancelled";
  const title = cancelled
    ? `Canceled after printing: ${id}`
    : `Changed after printing: ${id}`;
  const blocks = [
    p(cancelled
      ? `**${id}** is due today, ${label(date)}, and was canceled after ` +
        "its packing slip went out. Don't pack it. The attached sheet " +
        "says so for the packing table."
      : `**${id}** is due today, ${label(date)}, and changed after its ` +
        "packing slip went out. The attached PDF has a sheet saying what " +
        "changed and a new slip: throw away the old one."),
  ];

  if (!cancelled && entry.changes.length) {
    blocks.push(heading("What changed"), list(entry.changes));
  }
  blocks.push(adminFooter(links));

  return {
    subject: title,
    ...render(title, blocks, links, { tag: "Packing slips" }),
  };
};

// A short line for the CLI and logs, with the farm's own name for where
// the order goes.
export const summaryLine = (order) =>
  `${order.id} ${order.status} ${dollars(order.totals.total)} ` +
  `${placeOf(order).name} ` +
  `${order.fulfilment.date} ` +
  `${order.customer.email}`;

// A paragraph with one link in it: `before`, the link's `words`, then
// `after`. A site address written in an email is a link (James,
// 2026-12-16), and the plain text reads the same words.
const pLinked = (before, words, url, after = "") => ({
  text: `${before}${words}${after}`,
  html: `<p>${inline(before)}<a href="${escape(url)}" style="color:${
    GREEN}">${escape(words)}</a>${inline(after)}</p>`,
});

// The blocks every email here is made of, for the emails kept in a
// module of their own (lib/mail-kit.mjs, #1029).
Object.assign(kit, {
  p, pLinked, heading, button, list, mono, row, render, firstName,
  contactUrl, customerFooter, quoted,
});
