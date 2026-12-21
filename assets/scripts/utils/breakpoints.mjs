// The site's breakpoints, the one source for every script that compares
// a width or builds a media query (#1135). They equal Bootstrap's
// $grid-breakpoints, which the stylesheets still read, and
// test/breakpoints.test.mjs fails when the two differ.

export const BREAKPOINTS = Object.freeze({
  sm: 576,
  md: 768,
  lg: 992,
  xl: 1200,
  xxl: 1400,
});

/**
 * The custom widths the stylesheets use beside Bootstrap's, named here
 * for Tailwind's `@theme` (#505). No page script reads them yet, and
 * test/breakpoints-custom.test.mjs holds them to the stylesheets. 360
 * and 414 are small phones (`359.98px`, `413.98px` in the cart, header,
 * touch and account styles), 480 is a narrow column (`30rem` and
 * `29.98rem` in the order and policy styles) and 1600 a wide screen
 * (the home page). No standard width serves any of them without moving
 * a page.
 */
export const CUSTOM_BREAKPOINTS = Object.freeze({
  phone: 360,
  phoneLg: 414,
  narrow: 480,
  wide: 1600,
});

const widthOf = (name) => {
  const width = BREAKPOINTS[name];
  if (width === undefined) throw new Error(`No breakpoint named ${name}`);
  return width;
};

// From the breakpoint up: Bootstrap's media-breakpoint-up.
export const up = (name) => `(min-width: ${widthOf(name)}px)`;

// Below the breakpoint: Bootstrap's media-breakpoint-down, 0.02px
// short of it so a fractional width never matches both.
export const down = (name) =>
  `(max-width: ${(widthOf(name) - 0.02).toFixed(2)}px)`;

// Below the breakpoint in rem, 0.01rem short of it: md gives the
// staging views' `(max-width: 47.99rem)`, as staging.css has it. A rem
// in a media query follows the browser's default font size, so this
// is not the same cutoff as down() for every reader.
export const downRem = (name) =>
  `(max-width: ${(widthOf(name) / 16 - 0.01).toFixed(2)}rem)`;
