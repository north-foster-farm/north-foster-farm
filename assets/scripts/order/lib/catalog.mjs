// Lookups over data/catalog.json. The SKU is the identifier everywhere.

// A group label without its parenthetical: "Eggs (per dozen)" -> "Eggs".
// The parenthetical is for the form; a line is named by the short
// form everywhere else (the cart, the emails, the Square order).
export const short = (label) => label.replace(/ \(.*\)$/, "");

// A pack label as a line shows it (#278): a letter first is a capital,
// "under 3.0 lbs" -> "Under 3.0 lbs"; a figure first stays. The
// catalog and Square keep their own.
export const packLabel = (label) =>
  label.charAt(0).toUpperCase() + label.slice(1);

// An item's label with its grade, where the catalog gives one (#300,
// Rhode Island's 250-RICR-40-20-7 wants grade and size on the
// invoice): "Grade A · Large". The catalog's `grade` is the one source.
// Every line name takes it (#336).
export const graded = (item) => (item.grade
  ? `${item.grade} · ${item.label}` : item.label);

// How a line is named in the cart, the emails and errors (#267). Most
// groups name it "Group, label": "Wings, 1.0 – 1.9 lbs"; a graded item
// "Group, grade · label": "Eggs, Grade A · Large" (#336). A group whose
// `lines` is "name" uses each item's own name instead, as Other Items
// does, its group name saying nothing: "Livers, 1.0 – 1.4 lbs". `row` is
// the line under its group's heading in a grouped cart: "Grade A · Large"
// under Eggs.
const lineNames = (group, item) => (group.lines === "name"
  ? { lineName: item.name, row: item.name }
  : {
    lineName: `${short(group.label)}, ${graded(item)}`,
    row: graded(item),
  });

// The name sent for a Square line that goes without a variation id
// (lib/square.mjs, no catalog configured): the catalog's own, or for a
// graded item its line name. A line sent with its variation id, as in
// production, takes the name from Square's own catalog instead, so the
// egg variations there carry the line name themselves (#300, #336).
const squareName = (group, item, lineName) => (item.grade
  ? lineName : item.name);

// A SKU as the catalog knows it now: an old one, from a past order's
// Reorder link, a saved cart, a paid order or a stock count, through
// the renames in data/skuAliases.json (docs/sku-map.csv, #267). An
// order holding a renamed SKU is changed under its new one, and one
// holding a SKU no rename leads to still can't be (2026-12-15, #287:
// this said an order holding any old SKU can't be changed).
export const current = (sku, aliases = {}) =>
  (Object.hasOwn(aliases, sku) ? aliases[sku] : sku);

// Lines with each SKU as the catalog knows it now, and nothing else
// changed: no merge, no quantity read. For a paid order's lines and an
// edit's, which the validator reads as they come (#287).
export const currentSkus = (lines, aliases) => lines.map((line) =>
  (line && typeof line.sku === "string"
    ? { ...line, sku: current(line.sku, aliases) } : line));

// A saved cart's lines with each SKU as the catalog knows it now (a
// renamed one merged into any line already under its new name), and
// nothing else changed: a line the catalog can't show stays, for an
// order being edited may hold it (#322).
export const currentLines = (lines, aliases) => {
  const kept = new Map();

  for (const line of Array.isArray(lines) ? lines : []) {
    if (!line || typeof line.sku !== "string") continue;

    const sku = current(line.sku, aliases);
    const qty = Math.floor(Number(line.qty)) || 0;

    kept.set(sku, { ...line, sku, qty: (kept.get(sku)?.qty || 0) + qty });
  }

  return [...kept.values()];
};

// What a paid order holds, by SKU as the catalog knows it now: { [sku]:
// qty }, a renamed line summed into its new SKU (#287). The order page
// counts it as available while the order is changed, so a line that
// sold out since can stay.
export const heldOf = (lines, aliases) => {
  const held = {};

  for (const { sku, qty } of currentSkus(lines || [], aliases)) {
    held[sku] = (held[sku] || 0) + qty;
  }

  return held;
};

// Lines keyed by SKU as the catalog knows it now: each SKU to its first
// line, under that SKU, with the quantity of every line it covers
// (#287). A product stored under two SKUs is one entry.
export const linesByCurrent = (lines, aliases) => {
  const out = new Map();

  for (const line of currentSkus(lines || [], aliases)) {
    const seen = out.get(line.sku);

    out.set(line.sku, seen ? { ...seen, qty: seen.qty + line.qty } : line);
  }

  return out;
};

// What of a saved cart the header can show: its current lines the
// catalog sells, at one or more. The count and the mini cart read
// this, so the badge never counts what the mini cart can't show.
// `known` is a Set or Map of the SKUs on sale.
export const shownLines = (lines, aliases, known) => currentLines(
  lines, aliases
).filter((line) => known.has(line.sku) && line.qty >= 1);

export const indexCatalog = (catalog) => {
  const index = new Map();

  for (const group of catalog.groups) {
    for (const item of group.items) {
      const names = lineNames(group, item);

      index.set(item.sku, {
        ...item,
        groupKey: group.key,
        groupLabel: group.label,
        groupName: short(group.label),
        ...names,
        squareName: squareName(group, item, names.lineName),
        note: item.note || item.grade || "",
      });
    }
  }

  return index;
};

// An archived item is hidden everywhere and never sold, whatever its
// stock (#267). Every other restock type ("seasonal", "soon",
// "hiatus", "discontinued") only labels an item while it is out, and
// "hidden" (#492) leaves it off the page while it is out: stock wins.
export const archived = (item) => !!item && item.restock === "archived";

// An item the catalog marks `alwaysInStock` (#511, James, 2026-10-28)
// sells by its inStock flag alone: no count shows, no quantity is
// capped and no order is refused for stock, whatever Square counts.
// Its restock type still labels it when the flag is off.
export const uncounted = (item) => !!item && item.alwaysInStock === true;
