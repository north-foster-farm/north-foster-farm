// Criteria tests for the gift card dialog's amount (#1130, Gift card
// dialog: default to the lowest amount and show the chosen preset), the
// parts a browser proves. One test for each box of the issue's "Done
// when" list, named for it word for word. The fifth box, the default
// read from data/gift-cards.json, is test/gift-preset.criteria.mjs.
//
// The name keeps this file out of the Playwright run, which takes
// *.spec.mjs, until the change is built: the implementer renames it to
// gift-preset.spec.mjs then. Written before the implementation, by a
// different agent. What each test expects is the contract.
//
// "Shown as chosen", as the issue's spec reads it: the preset's button
// says so to assistive technology with aria-pressed="true", every
// other preset says aria-pressed="false", and the chosen one looks
// different from the rest with no control in the dialog focused and
// the pointer away from them.

import { readFileSync } from "node:fs";

import {
  GIFT, cartShown, giftAdded, orderPage,
} from "./support/gift-cart.mjs";
import { expect, test } from "./support/order.mjs";

const PRESET = "[data-gift-preset]";
const EDIT = "[data-gift-edit]";

// The presets, read when a test runs, and the lowest of them.
const caps = () => JSON.parse(readFileSync(
  new URL("../data/gift-cards.json", import.meta.url), "utf8"
));
const lowest = () => Math.min(...caps().presets);

const openNew = async (page) => {
  const dialog = page.locator(GIFT.dialog);

  await page.locator(GIFT.buy).click();
  await expect(dialog).toBeVisible();

  return dialog;
};

// Each preset as the page draws it: its dollars, its aria-pressed, and
// how it looks, read with nothing focused and the pointer elsewhere.
const presetsOf = async (dialog) => {
  await dialog.page().mouse.move(0, 0);
  await dialog.evaluate(() => document.activeElement?.blur());

  return dialog.locator(PRESET).evaluateAll((els) => els.map((el) => {
    const s = getComputedStyle(el);

    return {
      value: Number(el.value),
      pressed: el.getAttribute("aria-pressed"),
      focused: el === document.activeElement,
      look: [s.backgroundColor, s.color, s.borderColor, s.boxShadow,
        s.fontWeight, s.outlineStyle].join(" | "),
    };
  }));
};

// The presets shown as chosen: `want` is a preset's dollars, or null
// for none. Polled, so a button's transition can finish.
const expectChosen = async (dialog, want, what) => {
  await expect.poll(async () => {
    const shown = await presetsOf(dialog);
    const chosen = shown.filter((p) => p.pressed === "true");
    const rest = shown.filter((p) => p.pressed !== "true");

    return {
      chosen: chosen.map((p) => p.value),
      othersFalse: rest.every((p) => p.pressed === "false"),
      noneFocused: shown.every((p) => !p.focused),
      // The chosen preset looks unlike every other one.
      stands: chosen.length === 0
        || rest.every((p) => p.look !== chosen[0].look),
    };
  }, { message: what }).toEqual({
    chosen: want === null ? [] : [want],
    othersFalse: true, noneFocused: true, stands: true,
  });
};

test.describe("the gift card dialog's amount (#1130)", () => {
  test("A new gift card dialog opens with the lowest preset shown as " +
    "chosen and its amount in the input", async ({ page }) => {
    await orderPage(page);

    const dialog = await openNew(page);

    await expect(dialog.locator(GIFT.amount)).toHaveValue(String(lowest()));
    await expectChosen(dialog, lowest(), "a new card");

    // Again after a card is added: the next new card starts over.
    await dialog.locator(`${PRESET}[value='${caps().presets.at(-1)}']`)
      .click();
    await dialog.locator("[data-gift-by][value='print']").check();
    await dialog.locator(GIFT.save).click();
    await expect(dialog).toBeHidden();

    const next = await openNew(page);

    await expect(next.locator(GIFT.amount)).toHaveValue(String(lowest()));
    await expectChosen(next, lowest(), "the next new card");
  });

  test("Clicking a different preset shows it as chosen, shows no other " +
    "as chosen, and puts its amount in the input", async ({ page }) => {
    await orderPage(page);

    const dialog = await openNew(page);
    const { presets } = caps();
    // Every other preset in turn, then back to the lowest.
    const order = [...presets.filter((p) => p !== lowest()).reverse(),
      lowest()];

    for (const preset of order) {
      await dialog.locator(`${PRESET}[value='${preset}']`).click();
      await expect(dialog.locator(GIFT.amount)).toHaveValue(String(preset));
      await expectChosen(dialog, preset, `after clicking ${preset}`);
    }
  });

  test("Typing an amount that matches no preset leaves no preset shown " +
    "as chosen", async ({ page }) => {
    await orderPage(page);

    const dialog = await openNew(page);
    const { min, max, presets } = caps();
    const amount = dialog.locator(GIFT.amount);
    // Within the caps, and no preset's dollars.
    const offPreset = [lowest() + 1, min, max]
      .find((n) => n >= min && n <= max && !presets.includes(n));

    await amount.fill(String(offPreset));
    await expectChosen(dialog, null, `typed ${offPreset}`);

    // Typed one key at a time over a chosen preset, as a person types.
    await dialog.locator(`${PRESET}[value='${presets.at(-1)}']`).click();
    await amount.fill("");
    await amount.pressSequentially(String(offPreset));
    await expect(amount).toHaveValue(String(offPreset));
    await expectChosen(dialog, null, `typed ${offPreset} key by key`);
  });

  test("Editing a card from the cart opens with that card's amount, and " +
    "its preset shown as chosen when one matches", async ({ page }) => {
    const { order } = await orderPage(page);
    const { min, max, presets } = caps();
    // A preset other than the lowest, so the default cannot pass for it,
    // and an amount that is no preset's.
    const preset = Math.max(...presets);
    const offPreset = [lowest() + 1, min, max]
      .find((n) => n >= min && n <= max && !presets.includes(n));

    await giftAdded(page, {
      by: "print", to: "Sam Example", amount: String(preset),
    });
    await giftAdded(page, {
      by: "print", to: "Robin Example", amount: String(offPreset),
    });
    await cartShown(order);

    const dialog = page.locator(GIFT.dialog);
    const line = (name) => page.locator(GIFT.line).filter({ hasText: name });

    await line("Sam").locator(EDIT).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(GIFT.amount)).toHaveValue(String(preset));
    await expectChosen(dialog, preset, `editing the $${preset} card`);
    await dialog.locator("[data-gift-cancel]").click();
    await expect(dialog).toBeHidden();

    await line("Robin").locator(EDIT).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(GIFT.amount)).toHaveValue(String(offPreset));
    await expectChosen(dialog, null, `editing the $${offPreset} card`);
  });
});

// A preset's focus indicator, once its transitions have run: its
// outline, when one is drawn, and its box-shadow. `ring` is the
// button's own focus ring, Bootstrap's --bs-btn-focus-box-shadow,
// resolved as the browser draws it.
const indicatorOf = (button) => button.evaluate(async (el) => {
  await Promise.all(el.getAnimations().map((a) => a.finished));

  const s = getComputedStyle(el);
  const drawn = s.outlineStyle !== "none" && s.outlineWidth !== "0px";
  const probe = el.appendChild(document.createElement("span"));

  probe.style.boxShadow = "var(--bs-btn-focus-box-shadow)";
  const ring = getComputedStyle(probe).boxShadow;

  probe.remove();

  return {
    look: [drawn ? [s.outlineStyle, s.outlineWidth, s.outlineColor,
      s.outlineOffset].join(" ") : "no outline", s.boxShadow].join(" | "),
    boxShadow: s.boxShadow,
    ring,
    pressed: el.getAttribute("aria-pressed"),
    focusVisible: el.matches(":focus-visible"),
  };
});

test.describe("the gift card dialog's focus on a preset (#1130)", () => {
  // The first two boxes as screenshots of the build read them (WCAG
  // 2.4.7): choosing a preset from the keyboard must not hide where
  // the focus is.
  test("A preset reached by keyboard and pressed with Space still " +
    "shows a visible focus indicator, and an unpressed preset's focus " +
    "indicator is unchanged", async ({ page }) => {
    await orderPage(page);

    const dialog = await openNew(page);
    const { presets } = caps();
    const from = presets.indexOf(lowest());
    // The preset beside the lowest, reached with Tab, or Shift+Tab when
    // the lowest comes last.
    const ahead = from + 1 < presets.length;
    const target = dialog.locator(
      `${PRESET}[value='${presets[ahead ? from + 1 : from - 1]}']`
    );

    await page.mouse.move(0, 0);
    await dialog.locator(`${PRESET}[value='${lowest()}']`).focus();
    const resting = await indicatorOf(target);

    await page.keyboard.press(ahead ? "Tab" : "Shift+Tab");
    await expect(target).toBeFocused();

    // Unpressed and focused: the button's own focus ring, which it
    // does not show at rest.
    const unpressed = await indicatorOf(target);

    expect(unpressed.pressed, "the preset tabbed to").toBe("false");
    expect(unpressed.focusVisible, "focus from the keyboard").toBe(true);
    expect(unpressed.boxShadow, "an unpressed preset's focus ring")
      .toBe(unpressed.ring);
    expect(unpressed.look, "unpressed, focused against at rest")
      .not.toBe(resting.look);

    // Pressed with Space, the focus stays on it and still shows.
    await page.keyboard.press("Space");
    await expect(target).toHaveAttribute("aria-pressed", "true");
    await expect(target).toBeFocused();

    const focused = await indicatorOf(target);

    expect(focused.focusVisible, "still focus from the keyboard")
      .toBe(true);

    await dialog.evaluate(() => document.activeElement?.blur());
    await expect(target).not.toBeFocused();

    const unfocused = await indicatorOf(target);

    expect(unfocused.pressed, "still pressed, unfocused").toBe("true");
    expect(focused.look, "pressed: focused against unfocused")
      .not.toBe(unfocused.look);
  });
});
