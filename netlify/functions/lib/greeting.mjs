// The name an email greets by (#1105): the one place it is worked
// out. Every email that greets someone asks here, and nothing else
// derives a first name (test/greeting.test.mjs holds both).
//
// `who` is a customer record or a single name. By James's decision A2
// on #1110 (2026-12-21):
// - A single name (a gift card's recipient) is greeted whole, as
//   typed: "Mary Ann Example" is never cut at a space.
// - A record that stores a first or a last name is greeted by its
//   stored first name alone, whole, so an empty first name gives no
//   name and never the last one (#496).
// - A record with only `name`, from before the name split, keeps the
//   greeting it had before #1105: the first word of that name.
// Every name is trimmed, and its line breaks, tabs, other control
// characters and runs of spaces read as one space.
// -> the name, or "" when there is none

// A name as it reads: spaced once, trimmed.
const tidy = (s) => String(s || "").replace(/[\s\p{Cc}]+/gu, " ").trim();

// The record's name, by A2.
const recordName = (record) => (record.firstName || record.lastName
  ? tidy(record.firstName)
  : tidy(record.name).split(" ")[0]);

export const greetingName = (who) => (who && typeof who === "object"
  ? recordName(who)
  : tidy(who));

// The greeting's words for `who`: "Hi Mary Ann," or, with no name to
// greet by, "Hi,".
export const greeting = (who) => {
  const name = greetingName(who);

  return name ? `Hi ${name},` : "Hi,";
};
