// The parts a customer's page is drawn from: the packing slip
// (lib/packing.mjs, #292) and the gift card receipt
// (lib/giftcard-receipt.mjs, #1029), which James asked to look like
// one (2026-12-16). Each draws on a `doc` from lib/pdf.mjs.

import signatures from "../../../data/signatures.json" with { type: "json" };
import { company } from "./company.mjs";
import { widthOf, wrap } from "./pdf.mjs";
import { mark, wordmark } from "./slip-assets.mjs";

export const M = 54;
export const RIGHT = 612 - M;
export const CENTER = 306;
export const LINE = 15;
// The most lines one field or item name takes; past that it ends
// in an ellipsis, so a long note can't run on for pages.
export const FIELD_ROWS = 12;

// The slip's colours: the site's $primary, which the logo, the emails
// and the gate use; its body text; $gray-600; the green, faint, for
// rules. The green prints as a dark gray in black and white.
export const GREEN = "#186243";
export const INK = "#212529";
export const MUTED = "#5e5e5f";
export const RULE = "#c5d6cc";
export const ALLER = { font: "aller" };

// The Price column's right edge; Amount ends at the table's.
export const PRICE_X = RIGHT - 90;

export const SLIP_THANKS = "Thank you for supporting local farms.";

// The farm's address as it goes on an envelope, one line each.
export const slipAddress = () => [
  company.name, company.address.street,
  `${company.address.city}, ${company.address.state} ${
    company.address.zip}`,
];

// The phone, the sales address, the website and the Instagram handle,
// from the site's data. The website is the sales address's domain.
export const slipContacts = () => [
  company.phone.display,
  company.email,
  company.email.split("@")[1],
  `@${new URL(signatures.shared.instagram.url).pathname.replace(/\//g, "")}`,
].join("  ·  ");

const slipFooter = (doc) => {
  doc.line(M, 680, RIGHT, 680, { width: 0.75, color: GREEN });
  doc.text(SLIP_THANKS, CENTER, 698, {
    ...ALLER, size: 11, bold: true, color: GREEN, align: "center",
  });
  doc.text(slipContacts(), CENTER, 714, {
    ...ALLER, size: 9, color: INK, align: "center",
  });
  slipAddress().forEach((row, i) => doc.text(row, CENTER, 729 + i * 10.5, {
    ...ALLER, size: 8, color: MUTED, align: "center",
  }));
};

// A new page with the header and the footer: the hen and wordmark,
// what the page is (`label`) and its number (`id`), the green stripe
// the site's header has.
export const slipHead = (doc, label, id) => {
  doc.page();

  const w = doc.art(mark, M, 44, { height: 44, color: GREEN });

  // The header's proportions (_header.scss, lg): the wordmark 20/48
  // the hen's height, centered on it, 12/48 of it away.
  doc.art(wordmark, M + w + 11, 66 - 44 * 20 / 96, {
    height: 44 * 20 / 48, color: GREEN,
  });
  doc.text(label, RIGHT, 60, {
    ...ALLER, size: 9, color: MUTED, align: "right",
  });
  doc.text(id, RIGHT, 79, {
    ...ALLER, size: 16, bold: true, color: GREEN, align: "right",
  });
  doc.rect(M, 98, RIGHT - M, 1.5, { fill: GREEN, stroke: 0 });
  slipFooter(doc);
};

// A word in a box: solid green with the word in white, or an outline
// with the word in green. Apart at a glance, in colour and in gray.
export const badge = (doc, { word, solid }, [x, top, w, h]) => {
  // The outline drawn inside the box, so both line up with the stripe.
  if (solid) doc.rect(x, top, w, h, { fill: GREEN, stroke: 0 });
  else {
    doc.rect(x + 1.25, top + 1.25, w - 2.5, h - 2.5, {
      stroke: 2.5, color: GREEN,
    });
  }
  doc.text(word, x + w / 2, top + h / 2 + 8, {
    ...ALLER, size: 22, bold: true, color: solid ? 1 : GREEN,
    align: "center",
  });
};

// A column of the page's details: a small label, then lines of text,
// each `[text, bold]`. -> the y below it.
export const column = (doc, [x, top, width], label, lines) => {
  let y = top;

  doc.text(label.toUpperCase(), x, y, {
    ...ALLER, size: 8, bold: true, color: MUTED,
  });
  y += 16;
  for (const [text, bold] of lines) {
    for (const row of wrap(text, width, {
      ...ALLER, size: bold ? 12 : 10.5, bold, rows: FIELD_ROWS,
    })) {
      doc.text(row, x, y, {
        ...ALLER, size: bold ? 12 : 10.5, bold, color: INK,
      });
      y += bold ? 16 : 14;
    }
  }

  return y;
};

// The items' slim green header row, its top at `top`.
export const tableHead = (doc, top) => {
  doc.rect(M, top, RIGHT - M, 15, { fill: GREEN, stroke: 0 });
  for (const [text, x, align] of [
    ["Qty", M + 36, "right"], ["Item", M + 50, "left"],
    ["Price", PRICE_X, "right"], ["Amount", RIGHT - 8, "right"],
  ]) {
    doc.text(text, x, top + 10.5, {
      ...ALLER, size: 9, bold: true, color: 1, align,
    });
  }
};

// The width an item's name wraps to.
export const ITEM_WIDTH = PRICE_X - 70 - M - 50;

// One item at `y`: its quantity, its name as wrapped `rows`, its unit
// price and its amount, then a faint rule. -> the y of the next.
export const itemRow = (doc, y, { qty, rows, price, amount }) => {
  doc.text(qty, M + 36, y, {
    ...ALLER, size: 11, bold: true, color: INK, align: "right",
  });
  rows.forEach((row, i) => doc.text(row, M + 50, y + i * LINE, {
    ...ALLER, size: 11, color: INK,
  }));
  doc.text(price, PRICE_X, y, {
    ...ALLER, size: 11, color: INK, align: "right",
  });
  doc.text(amount, RIGHT - 8, y, {
    ...ALLER, size: 11, color: INK, align: "right",
  });

  const under = y + rows.length * LINE - 4;

  doc.line(M, under, RIGHT, under, { width: 0.5, color: RULE });

  return under + 18;
};

// The totals as one right-aligned ledger (James, 2026-10-24, round
// 4): each line's label ends where the amounts' column begins. A rule
// above Total and above Due separates the sections (round 6), each
// from the left edge of the "T" in "Total" to the right margin. `at`
// holds the `y` the next row goes at. -> { row, gap }
export const ledger = (doc, at) => {
  const LABEL_X = RIGHT - 70;
  const RULE_X = LABEL_X
    - widthOf("Total", { ...ALLER, size: 12, bold: true });

  return {
    row(name, value, bold) {
      const size = bold ? 12 : 11;

      doc.text(name, LABEL_X, at.y, {
        ...ALLER, size, bold, color: INK, align: "right",
      });
      doc.text(value, RIGHT - 8, at.y, {
        ...ALLER, size, bold, color: INK, align: "right",
      });
      at.y += LINE;
    },
    gap() {
      doc.line(RULE_X, at.y, RIGHT, at.y, { width: 0.5, color: RULE });
      at.y += 21;
    },
  };
};
