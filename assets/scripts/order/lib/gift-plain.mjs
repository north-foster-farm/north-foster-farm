// What a gift card's words may hold (#1029, step 4, criteria 16, 18,
// 22 and 23; docs/gift-cards.md, "Plain words"). A card goes out in the
// farm's own email, so its message, its recipient's name and its
// giver's name hold no link, email address or phone number, a name
// never poses as the farm, and only a message breaks a line. Typed text
// is judged in its plain form (NFKC, no invisible format character),
// and that form is what is kept, shown and emailed. One source for the
// page's dialog and the server's gate. The words are drafts.

// The plain form: NFKC, then no format character (a zero-width space,
// a joiner, a soft hyphen).
export const plainText = (text) => String(text).normalize("NFKC")
  .replace(/\p{Cf}/gu, "");

// A message's plain form, its CR LF as LF.
export const plainMessage = (text) => plainText(String(text)
  .replace(/\r\n/g, "\n")).trim();

// A control or line-separating character. A message may hold "\n".
const BREAK = /[\p{Cc}\u2028\u2029]/u;
const MESSAGE_BREAK = /[^\P{Cc}\n]|[\u2028\u2029]/u;

export const multiline = (text, { message = false } = {}) =>
  (message ? MESSAGE_BREAK : BREAK).test(String(text));

// Typed text folded before it is judged (criterion 33): every dash as
// "-" and every decimal digit, in any script, as its ASCII one.
const digitOf = (c) => {
  const code = c.codePointAt(0);
  let k = 0;

  while (k < 9 && /\p{Nd}/u.test(String.fromCodePoint(code - k - 1))) k++;

  return String(k);
};
const folded = (text) => plainText(text).replace(/\p{Pd}/gu, "-")
  .replace(/\p{Nd}/gu, (c) => (/[0-9]/.test(c) ? c : digitOf(c)));

// The endings a link's domain has: always these, and those that are
// ordinary words only when a slash follows.
const ALWAYS = ["com", "net", "org", "io", "biz", "ly", "xyz"];
const WORDY = ["me", "us", "co", "info", "top", "link", "click", "shop",
  "app"];
// A dot in any spelling but words: ".", "。", "[.]", "(.)".
const DOT = String.raw`(\.|。|\[\.\]|\(\.\)|\[dot\]|\(dot\))`;
const ending = (list, after) => new RegExp(String.raw`[\p{L}\p{N}-]${DOT}(${
  list.join("|")})${after}(\s+\S)?`, "giu");
const DOMAIN = ending(ALWAYS, "(?![\\p{L}\\p{N}])");
const SLASHED = ending(WORDY, "(?=/)");
const SPELLED = /[\p{L}\p{N}]\s+dot\s+(?:com|net|org)(?![\p{L}\p{N}])/iu;
const SCHEME = /(?:^|[^\p{L}\p{N}])(?:https?:|www\.)/iu;
const IP = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/;
const ADDRESS = /\S@[\p{L}\p{N}]/u;

// A sentence joined without its space ("Feliz Natal.Com amor") is no
// link: a literal dot, an ending written as a word that starts a
// sentence, and more words after it.
const joined = ([, dot, end, more]) => dot === "." && !!more
  && /^\p{Lu}\p{Ll}+$/u.test(end);

const domained = (text) => [...text.matchAll(DOMAIN),
  ...text.matchAll(SLASHED)].some((found) => !joined(found));

// A run of digits and the marks that join a phone number's parts.
const RUN = /\+?\d(?:[\s\-.()/,]*\d)*/g;

// A phone number's digit groups, written as their lengths would be
// read, whatever separates them (criterion 37): one group of 10
// digits, or 11 beginning with 1, or 3, 3 and 4 with or without a
// leading 1, anywhere in the run. A list of separate numbers is none.
const SHAPES = [/(?:^|,)1?\d{10}(?=,|$)/,
  /(?:^|,)(?:1,)?\d{3},\d{3},\d{4}(?=,|$)/];

// A phone number: a run with a phone's groups, "+" and 8 to 15 digits,
// or the local three and four standing alone, joined by anything but
// a comma ("Room 101, 2025" is a room and a year, #1066).
const phone = (run) => {
  const groups = run.match(/\d+/g);
  const digits = groups.join("").length;

  if (run.startsWith("+")) return digits >= 8 && digits <= 15;

  const shape = groups.join(",");

  return SHAPES.some((s) => s.test(shape))
    || (/^\d{3},\d{4}$/.test(shape) && !run.includes(","));
};

const phoned = (text) => (text.match(RUN) || []).some(phone);

// A link, an email address or a phone number, in its folded form.
export const linked = (text) => {
  const plain = folded(text);

  return SCHEME.test(plain) || ADDRESS.test(plain) || IP.test(plain)
    || SPELLED.test(plain) || domained(plain) || phoned(plain);
};

// The letters that pass for Latin ones: other scripts' and small
// capitals.
const LOOKALIKE = {
  а: "a", в: "b", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c",
  т: "t", у: "y", х: "x", і: "i", ј: "j", ѕ: "s", ԁ: "d", ո: "n", ա: "w",
  α: "a", β: "b", ε: "e", η: "n", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p",
  τ: "t", υ: "u", χ: "x", ϲ: "c", ᴀ: "a", ʙ: "b", ᴄ: "c", ᴅ: "d", ᴇ: "e",
  ꜰ: "f", ɢ: "g", ʜ: "h", ɪ: "i", ᴊ: "j", ᴋ: "k", ʟ: "l", ᴍ: "m", ɴ: "n",
  ᴏ: "o", ᴘ: "p", ʀ: "r", ꜱ: "s", ᴛ: "t", ᴜ: "u", ᴠ: "v", ᴡ: "w", ʏ: "y",
  ᴢ: "z",
};
const SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u,
  /\p{Script=Greek}/u, /\p{Script=Armenian}/u];

// A word whose letters come from more than one of those scripts.
const mixed = (word) => SCRIPTS.filter((script) => script.test(word))
  .length > 1;

// The farm's name however it is lettered (criterion 34): accents
// dropped, look-alikes and small capitals as plain Latin, and all but
// letters removed, holding "fosterfarm". Or its initials as a word of
// their own (criterion 16).
export const farmNamed = (text) => {
  const lower = plainText(text).normalize("NFD").replace(/\p{M}/gu, "")
    .toLowerCase();
  const letters = [...lower].map((c) => LOOKALIKE[c] || c).join("")
    .replace(/[^a-z]/g, "");

  return letters.includes("fosterfarm")
    || lower.split(/\s+/).some((w) => w.replace(/[^a-z]/g, "") === "nff");
};

// Whether a name mixes alphabets in one word.
export const mixedName = (name) => plainText(name).split(/[^\p{L}]+/u)
  .some(mixed);

export const MESSAGE_LINKED = "A gift card message can't hold a link, " +
  "an email address, or a phone number.";
export const MESSAGE_BROKEN = "A gift card message can't hold tabs or " +
  "special characters. Line breaks are fine.";

// Why the recipient's name `to`, as typed, is refused, or null.
export const recipientError = (to) => {
  if (multiline(to)) return "Write the recipient's name on one line.";
  if (linked(to)) {
    return "The recipient's name can't hold a link, an email address, " +
      "or a phone number.";
  }
  if (farmNamed(to)) {
    return "The recipient's name can't include our farm's name.";
  }

  return mixedName(to) ? "Write the recipient's name in one alphabet."
    : null;
};

// Why the buyer's names, as typed at checkout, can't go on a card as
// its giver, or null.
export const giverError = ({ firstName, lastName } = {}) => {
  const typed = [firstName, lastName]
    .map((v) => (typeof v === "string" ? v : ""));
  const name = typed.join(" ");

  if (typed.some((v) => multiline(v))) return "Write your name on one line.";
  if (linked(name)) {
    return "Your name goes on the gift card, so it can't hold a link, " +
      "an email address, or a phone number.";
  }
  if (farmNamed(name)) {
    return "Your name goes on the gift card, so it can't include our " +
      "farm's name.";
  }

  return mixedName(name) ? "Your name goes on the gift card, so write it " +
    "in one alphabet." : null;
};
