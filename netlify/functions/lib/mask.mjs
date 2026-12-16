// An email address as a production log line names a customer (James,
// #496): enough to check the right account was touched, without the
// address itself. The part before the @ and the domain are masked
// apart, each keeping its first three and last three characters with
// an asterisk for every one between; a part of six or fewer is all
// asterisks. abcdefgh@example.com becomes abc**fgh@exa*****com.
//
// A log line carries one in a field not named for personal data
// (`record`, not `email`), which log.mjs's scrubber would remove.

import { ALPHABET } from "./passes.mjs";

const KEEP = 3;

const maskPart = (part) => (part.length <= KEEP * 2
  ? "*".repeat(part.length)
  : part.slice(0, KEEP) + "*".repeat(part.length - KEEP * 2)
    + part.slice(-KEEP));

export const maskEmail = (email) => {
  const address = String(email || "").trim().toLowerCase();
  const at = address.lastIndexOf("@");

  if (at < 0) return maskPart(address);

  return `${maskPart(address.slice(0, at))}@${
    maskPart(address.slice(at + 1))}`;
};

// `text` with `email` masked wherever it appears, as typed or as a URL
// carries it (abc%40example.com, which the scrubber's pattern misses):
// for a service's error message, which names the address it was
// asked about.
const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const maskIn = (text, email) => {
  const address = String(email || "").trim().toLowerCase();

  if (!address) return String(text);

  const forms = [address, encodeURIComponent(address)].map(literal);

  return String(text).replace(new RegExp(forms.join("|"), "gi"),
    maskEmail(address));
};

// An address, wherever it sits (docs/resumable-jobs.md, "Masking"): a
// local part of letters of any script, digits and . _ % + ' -, an @, a
// fullwidth one or a %40, and a domain of letters, digits and dashes
// in labels joined by dots. The text around it is not part of it.
const MARK = "(?:@|＠|%40)";
const LOCAL = "[\\p{L}\\p{N}._%+'-]+";
const LABEL = "[\\p{L}\\p{N}-]+";
const ADDRESS = new RegExp(`(${LOCAL})${MARK}(${LABEL}(?:\\.${LABEL})*)`,
  "gu");
const MARKED = new RegExp(MARK, "u");

// What maskEmail leaves of a part longer than six characters is its
// first three, a star for each one between and its last three, and of
// a shorter part stars alone. The address pattern stops at a star, so
// in an address masked already it finds only the local part's last
// three and the domain's first three, each run into that part's
// stars, with the part's other three beyond them.
const BEFORE = /[^*\s]{3}\*+$/u;
const AFTER = /^\*+[^*\s]{3}/u;
const leftByMask = (found, local, domain, at, text) => local.length === 3
  && domain.length === 3 && BEFORE.test(text.slice(0, at))
  && AFTER.test(text.slice(at + found.length));

// Each part masked as maskEmail masks it, whichever mark joined them.
// Only what maskEmail itself leaves stays as it is, so an address is
// masked once however often its text passes through here, and a whole
// address between stars is masked like any other.
const maskAddress = (found, local, domain, at, text) => (
  leftByMask(found, local, domain, at, text)
    ? found : maskEmail(`${local}@${domain}`));

// A gift card code (lib/giftcard-records.mjs): 16 characters of the
// passes' alphabet in any case, between characters that are not
// letters or digits. Shown as four groups of four joined by single
// spaces or dashes, it is a code wherever it sits. As one token, it is
// not one inside a run of exactly 43 base64url characters, an address
// hash (lib/address-key.mjs).
const HASH = /(?<![\w-])([\w-]{43})(?![\w-])/;
const SYMBOL = `[${ALPHABET}]`;
const BOUND = ["(?<![A-Za-z0-9])", "(?![A-Za-z0-9])"];
const ALONE = `${BOUND[0]}${SYMBOL}{16}${BOUND[1]}`;
const SHOWN = `${BOUND[0]}${SYMBOL}{4}(?:[ -]${SYMBOL}{4}){3}${BOUND[1]}`;
const ALONE_ONE = new RegExp(ALONE, "i");
const ALONE_ALL = new RegExp(ALONE, "gi");
const SHOWN_ONE = new RegExp(SHOWN, "i");
const SHOWN_ALL = new RegExp(SHOWN, "gi");

// `text` in pieces, each address hash a piece of its own at an odd
// index, so a bare code is looked for only between them.
const piecesOf = (text) => String(text).split(HASH);

// `text` with every address masked as maskEmail masks one and every
// code hidden: for error text and alert detail, which may quote either.
export const maskText = (text) => piecesOf(String(text)
  .replace(ADDRESS, maskAddress).replace(SHOWN_ALL, "[code]"))
  .map((piece, i) => (i % 2 ? piece : piece.replace(ALONE_ALL, "[code]")))
  .join("");

// Whether `text` holds an address, masked or not, or a code: what a
// job's record may never hold (recordSafe, below).
export const unmasked = (text) => MARKED.test(String(text))
  || SHOWN_ONE.test(String(text))
  || piecesOf(text).some((piece, i) => i % 2 === 0 && ALONE_ONE.test(piece));

// Whether `text` shows an address with a part unmasked, or a code: what
// an alert may not carry from a job's `facts` (property 34). Only what
// maskEmail itself leaves counts as masked, as maskText reads it.
export const exposed = (text) => {
  const s = String(text);
  const shown = [...s.matchAll(ADDRESS)].some((found) => !leftByMask(
    found[0], found[1], found[2], found.index, s));

  return shown || SHOWN_ONE.test(s)
    || piecesOf(s).some((piece, i) => i % 2 === 0 && ALONE_ONE.test(piece));
};

// Every string a value holds, its keys and numbers included.
const stringsOf = (value) => (value !== null && typeof value === "object"
  ? Object.entries(value).flatMap(([k, v]) => [k, ...stringsOf(v)])
  : [String(value)]);

// `value`, unless it holds an address or a gift card code, which no
// record of a job may hold (docs/resumable-jobs.md, "Masking"):
// lib/job-base.mjs checks every key, subject, state and step's out.
export const recordSafe = (value) => {
  if (stringsOf(JSON.parse(JSON.stringify(value ?? null))).some(unmasked)) {
    throw new TypeError("A job's record may hold no email address and no " +
      "gift card code.");
  }

  return value;
};
