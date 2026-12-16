// Text a buyer typed (a name, a message), kept from becoming a link or
// a phone number in a mail app (#1029 criterion 27, #1066). Marked are
// each dot (".", and the ideographic and full- and half-width dots a
// browser reads as one), "@", ":" and "/", the last of the marks
// between two digits (spaces, "-", "(", ")" and ","), and every fourth
// digit of a longer run with nothing between. Each marked character
// is then wrapped in an element of its own in the HTML and followed by
// a zero-width space in the text, where no mail app joins across
// them. What a person reads is the same. The farm's own words are left
// alone.
//
// Nothing typed can pass for the mark (#1066, round 2): it is a run of
// private-use characters drawn when this module loads, typed text
// loses its own private-use characters before it is marked, and a
// rendered email loses any left over.

import { randomInt } from "node:crypto";

const PRIVATE_FIRST = 0xe000;
const PRIVATE_LAST = 0xf8ff;
const MARK_LENGTH = 8;
const MARK = String.fromCharCode(...Array.from({ length: MARK_LENGTH },
  () => randomInt(PRIVATE_FIRST, PRIVATE_LAST + 1)));
const ZW = String.fromCharCode(0x200b);
const PRIVATE = /[\ue000-\uf8ff]/g;
const DOTS = /[.@:/\u3002\uff0e\uff61]/g;
// The marks between two digits, line breaks aside: the email sets each
// line apart, and a mark wrapped there would split it.
const BETWEEN = /(?<=\d)(?:[^\S\n\r\u2028\u2029]|[-(),])+(?=\d)/g;

export const typed = (s) => String(s || "").replace(PRIVATE, "")
  .replace(DOTS, `$&${MARK}`).replace(BETWEEN, `$&${MARK}`)
  .replace(/\d{4}(?=\d)/g, `$&${MARK}`);

// Any character a mark follows.
const MARKED = new RegExp(`([^])${MARK}`, "g");
const TITLED = /(<title>[^<]*<\/title>)/;

// A subject with typed text in it, as it is read. -> the subject
export const subjectOf = (title) => title.replace(MARKED, "$1")
  .replace(PRIVATE, "");

// A rendered email with its marks made real, and no private-use
// character left in it. -> { text, html }
export const unmarked = ({ text, html }) => ({
  text: text.replace(MARKED, `$1${ZW}`).replace(PRIVATE, ""),
  html: html.replace(TITLED, (t) => t.replace(MARKED, `$1${ZW}`))
    .replace(MARKED, "<span>$1</span>").replace(PRIVATE, ""),
});
