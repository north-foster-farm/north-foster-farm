// The blocks every email in lib/templates.mjs is made of, for an email
// kept in a module of its own (lib/giftcard-mail.mjs, #1029).
// templates.mjs fills `kit` as it loads, which keeps its own exports
// to the messages alone (test/hostile-input.test.mjs). Import
// templates.mjs before reading `kit`.

export const kit = {};
