// The name an email greets by (#1105): the one place it is worked
// out. Every email that greets someone asks here, and nothing else
// derives a first name (test/greeting.test.mjs holds both).
//
// `who` is a customer record or a single name.
// - A record that stores a first or a last name is greeted by its
//   stored first name alone, so an empty first name gives no name and
//   never the last one (#496).
// - A name that exists only as one field (a gift card's recipient, a
//   record from before the name split) is greeted as typed, whole
//   (James, 2026-12-17). It is never cut at a space: "Mary Ann" is a
//   first name.
// -> the name, or "" when there is none
export const greetingName = (who) => {
  if (who && typeof who === "object") {
    return who.firstName || who.lastName ? who.firstName || ""
      : greetingName(who.name);
  }

  return String(who || "").trim();
};

// The greeting's words for `who`: "Hi Mary Ann," or, with no name to
// greet by, "Hi,".
export const greeting = (who) => {
  const name = greetingName(who);

  return name ? `Hi ${name},` : "Hi,";
};
