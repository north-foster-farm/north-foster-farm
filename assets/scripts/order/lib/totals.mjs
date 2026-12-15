// Money, in integer cents. Client figures are display only; the
// function recomputes everything here from the catalog on every
// submission.

import { balanceFields, balancesUsed } from "./balances.mjs";
import { perkEffects } from "./perks.mjs";

export const toCents = (dollars) => Math.round(Number(dollars) * 100);

export const dollars = (cents) => {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;

  return frac === 0
    ? `${sign}$${whole}`
    : `${sign}$${whole}.${String(frac).padStart(2, "0")}`;
};

// Highest tier whose threshold the subtotal meets. Tiers never stack.
export const discountFor = (subtotal, money) => {
  let best = null;

  for (const tier of money.bulkTiers) {
    if (subtotal >= toCents(tier.threshold)) best = tier;
  }

  return best
    ? { tier: best.threshold, amount: toCents(best.off) }
    : { tier: null, amount: 0 };
};

// The next tier above the subtotal and how far away it is.
export const nextTier = (subtotal, money) => {
  for (const tier of money.bulkTiers) {
    const threshold = toCents(tier.threshold);

    if (subtotal < threshold) {
      return { threshold, off: toCents(tier.off), gap: threshold - subtotal };
    }
  }

  return null;
};

// A customer's discount group, from money.discountGroups, as a
// percentage of the subtotal, in whole dollars, halves up (D5).
// -> { key, label, percent, amount }.
export const groupDiscountFor = (subtotal, group, money) => {
  const groups = money.discountGroups || {};
  const found = group && groups[group];

  if (!found || !(found.percent > 0)) return null;

  return {
    key: group,
    label: found.label || group,
    percent: found.percent,
    amount: Math.round(subtotal * found.percent / 10000) * 100,
  };
};

// A discount code from data/discount-codes.json, already looked up:
// { code, label, off } with `off` in whole dollars. -> { key, label,
// amount } or null. A code never takes more than the subtotal.
export const codeDiscountFor = (subtotal, code) => {
  if (!code || !(code.off > 0) || subtotal <= 0) return null;

  return {
    key: code.code,
    label: code.label || code.code,
    amount: Math.min(subtotal, toCents(code.off)),
  };
};

// A buying group's member price list (#471): a member pays the lower
// of an item's member price and its retail price, so a rise in retail
// shows as a whole-dollar discount on each item the lock holds down.
// `lock` is the group's `priceLock` (data/groups.json): { prices:
// { [sku]: dollars }, label? }. -> { key, label, amount, lines:
// [{ sku, off, qty, amount }] } in cents, or null while nothing is
// held down (today the member prices are retail).
export const lockDiscountFor = (lines, index, lock) => {
  if (!lock || !lock.prices) return null;

  const out = [];
  let amount = 0;

  for (const { sku, qty } of lines) {
    const item = index.get(sku);
    const locked = lock.prices[sku];

    if (!item || !(locked >= 0) || !(item.price > locked)) continue;

    const off = toCents(item.price - locked);

    out.push({ sku, off, qty, amount: off * qty });
    amount += off * qty;
  }

  return amount > 0
    ? { key: "lock", label: lock.label || "Member price", amount, lines: out }
    : null;
};

// Friends and family (#514): the whole-dollar amount off each item
// that Square's Friends and Fam discounts take at the register, about
// 10% of its price (James, 2026-10-29, decision 2), from
// `money.friendsAndFam.off` ({ [sku]: dollars }). An item with no
// amount gets none, and no item goes below nothing. -> { key, label,
// amount, lines: [{ sku, off, qty, amount }] } in cents, or null.
export const friendsDiscountFor = (lines, index, friends) => {
  if (!friends || !friends.off) return null;

  const out = [];
  let amount = 0;

  for (const { sku, qty } of lines) {
    const item = index.get(sku);
    const each = friends.off[sku];

    if (!item || !(each > 0)) continue;

    const off = Math.min(toCents(each), toCents(item.price));

    out.push({ sku, off, qty, amount: off * qty });
    amount += off * qty;
  }

  return amount > 0
    ? { key: "friends", label: friends.label || "Friends and family",
      amount, lines: out }
    : null;
};

// Family who are part of the business (#514, decision 3): 100% off,
// so the order is recorded and nothing is charged. Draft label.
export const familyDiscountFor = (subtotal) => (subtotal > 0
  ? { key: "family", label: "Family", amount: subtotal } : null);

// The lock while it holds: through its last day (`through`, an ISO
// date), by the order's own day in the farm's zone, the day it is
// placed or, for a change, was. After that a member pays retail
// (security review, 6425096526). -> the lock, or null.
export const lockOn = (lock, day) =>
  (lock && (!lock.through || day <= lock.through) ? lock : null);

// `lines` is [{ sku, qty }]; `index` is indexCatalog(catalog); `group`
// is the customer's discount group key, if any; `code` is a discount
// code entry, if a known one was typed; `lock` is a buying group
// member's member price list, if any. The bulk tier, the group
// discount, the code and the member price never stack: the customer
// gets the largest.
// `zipStatus` is the delivery ZIP's status from zipInfo, when known.
// `waiveFee` is a farm-issued pass that waives the delivery fee
// (#182): no fee and no outside-area fee, and `feeWaived` set when
// there was one to waive. Discounts apply as usual.
// `credit` is the account's store credit (#471, lib/credit.mjs) and
// `giftCard` its gift card money (#1029), in cents, as much of each
// as it holds: stored value, not a discount, so each comes off after
// every discount, and only when `use` says the customer chose it
// (`use.credit`, `use.giftCard`). Store credit, then gift card money,
// covers the products and then the fees (balances.mjs, 2026-12-15),
// and `total` is then the money due. `credit`, `creditFee` (the store
// credit that paid fees), `giftCard` and `giftCardFee` (the gift card
// money that did) are on the totals only when above zero. The fees
// stay as charged.
// `perks` is the customer's perk types in force (#514, lib/perks.mjs),
// which the caller has read from the signed-in account or the
// customer's record. A perk that lifts the fee waives it as a pass
// does, and `perks` on the totals names every one the order was
// priced with, so a change to the order keeps them. Friends and family
// and family are discounts like the rest: they compete, and the
// largest wins (James, 2026-10-29, decision 1). Free delivery is not
// a discount, so it goes with whichever wins.
// `giftCards` is what the cart's gift cards come to (#1029, step 4),
// in cents. It adds to `total` and to nothing else: `subtotal`, the
// discounts, the fee and the balances are the products' alone, and
// `giftCards` is on the totals only when above zero.
export const computeTotals = ({
  lines, method, index, money, group, code, lock, zipStatus,
  waiveFee = false, credit = 0, giftCard = 0, use = null, perks = [],
  giftCards = 0,
}) => {
  const perk = perkEffects(perks);
  let subtotal = 0;

  for (const { sku, qty } of lines) {
    const item = index.get(sku);

    if (item) subtotal += toCents(item.price) * qty;
  }

  const bulk = discountFor(subtotal, money);
  const byGroup = groupDiscountFor(subtotal, group, money);
  const byCode = codeDiscountFor(subtotal, code);
  const byLock = lockDiscountFor(lines, index, lock);
  const byFriends = perk.friends
    ? friendsDiscountFor(lines, index, money.friendsAndFam) : null;
  const byFamily = perk.family ? familyDiscountFor(subtotal) : null;
  const best = Math.max(
    bulk.amount, byGroup ? byGroup.amount : 0, byCode ? byCode.amount : 0,
    byLock ? byLock.amount : 0, byFriends ? byFriends.amount : 0,
    byFamily ? byFamily.amount : 0
  );
  // Family is the whole subtotal, which nothing beats: a tie goes to
  // it, so the record says why nothing was charged.
  const useFamily = !!byFamily && byFamily.amount === best;
  const useCode = !useFamily && !!byCode && byCode.amount === best
    && byCode.amount > 0;
  // A tie between the lock and the tier goes to the lock: it is the
  // member's own, and the record then says which group the order is.
  const useLock = !useFamily && !useCode && !!byLock
    && byLock.amount === best;
  // A tie between Friends and Fam and the tier or the group goes to
  // Friends and Fam: the register's own discount for the customer.
  const useFriends = !useFamily && !useCode && !useLock && !!byFriends
    && byFriends.amount === best;
  const usePerk = useFamily || useFriends;
  const useGroup = !usePerk && !useCode && !useLock && !!byGroup
    && byGroup.amount > bulk.amount;
  // An empty cart owes nothing, whatever method is chosen: Delivery
  // is the starting choice, and a fee on nothing read as a $5 order.
  const isDelivery = method === "delivery" && subtotal > 0;
  const baseFee = isDelivery && subtotal < toCents(money.feeWaivedAt)
    ? toCents(money.deliveryFee)
    : 0;
  // A Rhode Island address outside the published towns pays a flat
  // charge on top, never waived: it covers the extra miles.
  const areaFee = isDelivery && zipStatus === "unlisted"
    ? toCents(money.outsideAreaFee || 0)
    : 0;
  const owed = baseFee + areaFee;
  const feeWaived = (!!waiveFee || perk.fee) && owed > 0;
  const deliveryFee = feeWaived ? 0 : owed;

  const byPerk = useFamily ? byFamily : (useFriends ? byFriends : null);
  const discountAmount = byPerk ? byPerk.amount
    : useCode ? byCode.amount
      : (useLock ? byLock.amount
        : (useGroup ? byGroup.amount : bulk.amount));
  const discountLabel = byPerk ? byPerk.label
    : useCode ? byCode.label
      : (useLock ? byLock.label
        : (useGroup
          ? `${byGroup.label} (${byGroup.percent}%)`
          : (bulk.tier ? `Bulk discount ($${bulk.tier}+)` : null)));
  const owedBeforeCredit = subtotal - discountAmount + deliveryFee;
  // Square applies an order discount to the items alone (fakes audit,
  // 6426321360, C1), so a balance spent on a fee lowers the fee's
  // charge in Square instead (square-shapes.mjs).
  const used = balancesUsed({
    products: subtotal - discountAmount, fees: deliveryFee, credit,
    giftCard, use,
  });

  return {
    subtotal,
    discountTier: useCode || useGroup || useLock || usePerk ? null
      : bulk.tier,
    discountGroup: useGroup ? byGroup.key : null,
    discountCode: useCode ? byCode.key : null,
    discountLabel,
    discountAmount,
    deliveryFee,
    areaFee: feeWaived ? 0 : areaFee,
    // Only on an order that waived one, so no other record changes.
    ...(feeWaived ? { feeWaived: true } : {}),
    // Only on an order the member price held down (#471): the per-item
    // amounts Square shows on the receipt.
    ...(useLock ? { discountLock: true, lockLines: byLock.lines } : {}),
    // Only on an order a balance covered some of (#471, #1029).
    ...balanceFields(used),
    // Only on an order of a customer with a perk (#514).
    ...(perk.types.length ? { perks: perk.types } : {}),
    // Only on an order a perk's discount won: which one, and for
    // Friends and Fam the per-item amounts Square records.
    ...(byPerk ? { discountPerk: byPerk.key } : {}),
    ...(useFriends ? { perkLines: byFriends.lines } : {}),
    ...(giftCards > 0 ? { giftCards } : {}),
    total: owedBeforeCredit - used.credit - used.giftCard + giftCards,
  };
};

export const meetsMinimum = (totals, money) =>
  totals.subtotal - totals.discountAmount >= toCents(money.deliveryMinimum);
