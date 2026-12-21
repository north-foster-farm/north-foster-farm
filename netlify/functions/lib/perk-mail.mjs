// The email that tells an account about the perks the farm added
// (#1099), in the form of lib/templates.mjs and from its blocks
// (lib/mail-kit.mjs). It starts from the one-off James approved on
// 2026-12-17 for the friends perk: its subject, greeting, opening,
// benefit lines and two buttons are his. The words for several perks
// at once, the family perk's benefit and the start-day and end-date
// lines are the site's drafts for him.
//
// What a perk entitles a customer to comes from what it does
// (PERKS in assets/scripts/order/lib/perks.mjs), so a benefit two
// perks share is listed once.

import {
  PERKS, PERK_WAIT, perkName, spelledDay, through,
} from "../../../assets/scripts/order/lib/perks.mjs";
import { today } from "../../../assets/scripts/order/lib/zoned.mjs";
import { greeting } from "./greeting.mjs";
import { kit } from "./mail-kit.mjs";
import terms from "./terms.mjs";
import "./templates.mjs";

const { p, button, list, row, render, contactUrl } = kit;

// A perk's name in this email. The friends perk goes by its label in
// data/delivery.json (friendsAndFam), as in James's one-off, and the
// two single-benefit perks by their labels on the account page
// (perkName, #717). Only the family perk's name is the email's own,
// a draft for James.
const NAMES = {
  friends: terms.money.friendsAndFam.label,
  family: "Family",
  "free-delivery": perkName("free-delivery"),
  "minimum-waived": perkName("minimum-waived"),
};

// One line for each thing a perk does, in this order: the discount,
// then the fee, then the minimum. The friends and minimum lines are
// James's, and the fee line is the free-delivery perk's own label. The
// family line is the site's draft.
const DISCOUNTS = {
  friends: "Friends and family pricing on all products",
  family: "Family pricing on all products",
};
const LIFTS = {
  fee: NAMES["free-delivery"],
  minimum: "No minimum on delivery orders",
};

// What the perks entitle the customer to, each line once.
// -> ["Friends and family pricing on all products", ...]
export const perkBenefits = (types) => {
  const known = types.filter((type) => PERKS[type]);
  const discounts = known.map((type) => DISCOUNTS[PERKS[type].discount]);
  const lifts = Object.keys(LIFTS).filter((lift) =>
    known.some((type) => PERKS[type].lifts.includes(lift)));

  return [...new Set([...discounts.filter(Boolean),
    ...lifts.map((lift) => LIFTS[lift])])];
};

// "**A**", "**A** and **B**" or "**A**, **B**, and **C**".
const named = (perks) => {
  const names = perks.map((perk) => `**${NAMES[perk.type]}**`);

  if (names.length < 3) return names.join(" and ");

  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
};

const opening = (perks) => (perks.length === 1
  ? `Good news! We added the ${named(perks)} perk to your account. ` +
    "This entitles you to:"
  : `Good news! We added the ${named(perks)} perks to your account. ` +
    "Together they entitle you to:");

// A perk with a last day says so, after the list.
const endings = (perks) => perks.filter((perk) => perk.end)
  .map((perk) => p(`The ${NAMES[perk.type]} perk lasts ${
    through(perk.end)}.`));

// A perk that starts after `day` says when, after the list: "It starts
// March 3, 2027." for one perk, and by name among several. A draft.
const startings = (perks, day) => perks.filter((perk) => perk.start > day)
  .map((perk) => p(`${perks.length === 1 ? "It"
    : `The ${NAMES[perk.type]} perk`} starts ${spelledDay(perk.start)}.`));

// The email for the perks added, each { type, start, end }, in the
// order they were added. `name` is the customer's record or a single
// name, greeted as greeting.mjs says, and `day`, YYYY-MM-DD, the day
// it is sent.
export const perkAdded = (perks, {
  name = "", links = {}, day = today(new Date(), terms.timeZone),
} = {}) => {
  const known = perks.filter((perk) => PERKS[perk.type]);
  const title = known.length === 1 ? "We added a perk to your account"
    : "We added perks to your account";
  const blocks = [
    p(greeting(name)),
    p(opening(known)),
    list(perkBenefits(known.map((perk) => perk.type))),
    ...startings(known, day),
    ...endings(known),
    button("Browse our catalog", links.order),
    button("Go to your account", links.account, { outline: true }),
    row([["Contact us", contactUrl(links)]]),
  ];

  return { subject: title, ...render(title, blocks, links) };
};

const C = "customer";

// The perk email in the staging library (lib/library.mjs), whose
// notes say what waits on James.
export const perkEntries = [
  {
    id: "perk-added", name: "Perk added",
    when: `${PERK_WAIT / 60_000} minutes after the farm's latest change ` +
      "to an account's perks, or at once with bin/nff perks add --now",
    audience: C, tags: ["perk"],
    build: (links) => perkAdded([{ type: "friends", end: null }],
      { name: "Pat", links }),
  },
  {
    id: "perks-added", name: "Perks added, several at once",
    when: "Several perk changes inside the wait, told in one email",
    audience: C, tags: ["perk", "draft"],
    build: (links) => perkAdded([
      { type: "free-delivery", end: "2027-03-31" },
      { type: "minimum-waived", end: null },
    ], { name: "Pat", links }),
  },
];
