// The news list (#143): posts under a heading per year, a picture on
// each (its own or the default one, #914), ten a page, the next page
// appended as the reader nears the end, and the pager for anyone
// without scripts.
// Captions sit plainly under framed photos (83de703).
// docs/qa-launch.md, "The autumn refresh".

import { expect, test } from "./support/order.mjs";

const items = (page) => page.locator("[data-news-years] .news-item");
// Mobile WebKit has no mouse wheel; scroll the window instead.
const scroll = (page, y) => page.evaluate((by) => window.scrollBy(0, by), y);

const hrefs = (page) => items(page).evaluateAll((els) => els.map(
  (el) => new URL(el.querySelector(".news-item-title a").href).pathname
));

// Every post, in order, by walking the pager with scripts off.
const byPager = async (browser, baseURL) => {
  const context = await browser.newContext({
    baseURL, javaScriptEnabled: false,
  });
  const page = await context.newPage();
  const all = [];
  let pages = 0;

  await page.goto("/news/");
  for (;;) {
    pages += 1;
    all.push(...await hrefs(page));

    const older = page.locator("[data-news-next]");

    if (!await older.count()) break;

    // Read the next page only once it is all there (#506): the click
    // returns as the navigation starts, and on staging the rows were
    // read from a page still arriving, one with no title link yet.
    // Every row has one in the built pages; DOMContentLoaded is when
    // they are all parsed.
    const next = new URL(await older.getAttribute("href"), page.url());

    await older.click();
    await page.waitForURL(next.href, { waitUntil: "domcontentloaded" });
  }
  await context.close();

  return { all, pages };
};

test.describe("news page (#143)", () => {
  test("without scripts, the pager walks every post, ten a page",
    async ({ browser, baseURL }) => {
      const { all, pages } = await byPager(browser, baseURL);

      expect(pages).toBeGreaterThan(1);
      expect(all.length).toBeGreaterThan(10);
      expect(all.length).toBeLessThanOrEqual(pages * 10);
      expect(new Set(all).size, "no post twice").toBe(all.length);
    });

  test("scrolling loads every post once, one heading per year",
    async ({ page, browser, baseURL }) => {
      const { all } = await byPager(browser, baseURL);
      const failed = [];

      page.on("response", (res) => {
        if (res.status() < 400 || res.url().includes("/api/staging/")) {
          return;
        }

        failed.push(`${res.status()} ${res.url()}`);
      });
      await page.goto("/news/");
      await expect(page.locator("[data-news-pager]")).toBeHidden();

      for (let i = 0; i < 20; i += 1) {
        if ((await items(page).count()) >= all.length) break;
        await scroll(page, 4000);
        await page.waitForTimeout(500);
      }

      expect(await hrefs(page)).toEqual(all);
      await expect(page.locator("[role='status']").filter({
        hasText: /older posts? loaded\./,
      })).toHaveCount(1);

      const years = await page.locator(".news-year").evaluateAll(
        (els) => els.map((el) => el.dataset.year)
      );

      expect(new Set(years).size, "each year once").toBe(years.length);
      expect([...years].sort().reverse()).toEqual(years);
      for (const year of years) {
        await expect(page.locator(`.news-year[data-year='${year}'] h2`))
          .toHaveText(year);
      }

      // Every post's date sits under its own year.
      const misplaced = await page.locator(".news-year").evaluateAll(
        (els) => els.flatMap((el) => [...el.querySelectorAll("time")]
          .filter((t) => !t.dateTime.startsWith(el.dataset.year))
          .map((t) => t.dateTime))
      );

      expect(misplaced).toEqual([]);

      // One rule between every pair of neighbours, none above the
      // first post of a year or below the last, however the pages
      // were joined: the same 1px line and the same spacing.
      const rules = await page.locator(".news-year").evaluateAll(
        (els) => els.map((el) => [...el.querySelectorAll(".news-item")]
          .map((item) => {
            const s = getComputedStyle(item);

            return [s.borderTopWidth, s.borderBottomWidth,
              s.paddingTop, s.paddingBottom];
          }))
      );

      for (const year of rules) {
        year.forEach(([top, bottom, padTop, padBottom], i) => {
          expect(top).toBe(i === 0 ? "0px" : "1px");
          expect(bottom).toBe("0px");
          expect(padTop).toBe(padBottom);
        });
      }
      expect(failed, "nothing the appended posts ask for is missing")
        .toEqual([]);
    });

  test("a failed fetch brings the pager back, pointing at that page",
    async ({ page }) => {
      await page.route("**/news/page/2/", (route) => route.fulfill({
        status: 500, body: "",
      }));
      await page.goto("/news/");

      const pager = page.locator("[data-news-pager]");

      await scroll(page, 20_000);
      await expect(pager).toBeVisible();
      await expect(pager.locator("[data-news-next]"))
        .toHaveAttribute("href", /\/news\/page\/2\/$/);
      // Page 1 holds ten posts; the newest is the lead, above the rows.
      await expect(items(page)).toHaveCount(9);
    });

  // Since #914 (PR #923) a row's thumbnail is its post's own picture or,
  // for a post with none, the farm's default news picture, whose built
  // file keeps the name farm-news-default (news/thumb.html). No row
  // shows the mark any more: only the lead does, for a newest post
  // with no picture (news/lead.html), which the live page may not have.
  test("each post has a picture, its own or the default one",
    async ({ page }) => {
      await page.goto("/news/");
      const first = await items(page).evaluateAll((els) => els.map((el) => ({
        href: el.querySelector(".news-item-title a").getAttribute("href"),
        src: el.querySelector(".news-thumb img")?.getAttribute("src") || "",
      })));
      const isDefault = (p) => p.src.includes("farm-news-default");

      for (const post of first) {
        expect(post.src, post.href).not.toBe("");
      }
      expect(first.some((p) => !isDefault(p)),
        "some posts have their own pictures").toBe(true);

      const defaults = first.filter(isDefault).map((p) => p.src);

      expect(defaults.length, "some posts have the default picture")
        .toBeGreaterThan(0);
      // One default picture, never varied from row to row.
      expect(new Set(defaults).size).toBe(1);

      // Pictures are 4:3 and load.
      for (const img of await page.locator(".news-thumb img").all()) {
        await img.scrollIntoViewIfNeeded();
        await expect.poll(() => img.evaluate(
          (el) => el.complete && el.naturalWidth > 0
        )).toBe(true);

        const ratio = await img.evaluate(
          (el) => el.naturalWidth / el.naturalHeight
        );

        expect(Math.abs(ratio - 4 / 3)).toBeLessThan(0.02);
      }
    });

  test("captions sit plainly under framed photos", async ({ page }) => {
    for (const path of ["/about/", "/news/three-quarters-of-the-way/"]) {
      await page.goto(path);

      const captions = page.locator("main figcaption");

      expect(await captions.count(), path).toBeGreaterThan(0);
      for (const caption of await captions.all()) {
        await expect(caption, path).toHaveCSS(
          "background-color", "rgba(0, 0, 0, 0)"
        );
      }
    }
  });
});
