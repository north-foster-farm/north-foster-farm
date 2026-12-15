// Switching a paid order between pickup and delivery (#160, AO-17),
// through the account's edit endpoint. An on-farm pickup over the
// delivery minimum is switched to delivery (the fee is charged to the
// sandbox card), then back to pickup (the fee goes back). Each switch
// moves the fulfillment to a new Square order and tells the customer
// and the farm. Cancelled, refunded and deleted after.

import {
  NONCE, eggOrder, firstDate, firstPickup, postOrder,
} from "./support/api.mjs";
import { SKU, expect, test, uniqueEmail } from "./support/order.mjs";
import { TODAY, moneyFor } from "./support/money-day.mjs";
import { signIn } from "./support/session.mjs";
import {
  BACK_OFFICE_MISSING, BASE_URL, backOffice, clearMail, closeOrder,
  deleteCustomer, orderRecord, teardown, waitForMail,
} from "./support/staging.mjs";
import { withScope } from "./support/stock.mjs";

const UPDATED = "Your order is updated";

// One dozen is $7: enough to clear the delivery minimum in force on
// the day the spec runs ($50 from 2027-01-01), less any bulk tier they
// reach, in cents. Six on $40, eight on $50, and neither reaches a
// tier.
const MONEY = moneyFor(TODAY);
const DOZENS = Math.ceil(MONEY.deliveryMinimum / 7);
const TIER = [...MONEY.bulkTiers].reverse()
  .find((t) => DOZENS * 7 >= t.threshold);
const PAID = (DOZENS * 7 - (TIER ? TIER.off : 0)) * 100;

// No retries (#693): a retry would pay a second time on staging.
test.describe.configure({ mode: "serial", retries: 0 });

test.describe("switching a paid order between pickup and delivery", () => {
  test.skip(!backOffice().ready, BACK_OFFICE_MISSING);

  const email = uniqueEmail("switch");
  let orderId;
  let since;
  let cookies;
  let api;

  // The sign-in of the first test, with this test's own stock pins
  // (#507): a context kept from the test before would carry its scope,
  // whose pins went with it.
  const signedIn = async (playwright, stockScope) => {
    if (api) await api.dispose();
    api = await playwright.request.newContext({
      baseURL: BASE_URL,
      storageState: { cookies: withScope(cookies, stockScope), origins: [] },
      extraHTTPHeaders: { Origin: BASE_URL },
    });
  };

  test.beforeAll(async ({ request }) => {
    since = new Date();

    const { status, body } = await postOrder(request, await eggOrder(
      request, { email, nonce: NONCE.ok, qty: DOZENS, claimedTotal: PAID }
    ));

    expect(status, JSON.stringify(body)).toBe(200);
    orderId = body.orderId;
  });

  test.afterAll(async () => {
    if (api) await api.dispose();
    await teardown([
      () => (orderId ? closeOrder(orderId) : null),
      () => deleteCustomer(email),
      () => clearMail({ to: email, since }),
    ]);
  });

  // The edit as the page would send it: the first answer names the
  // new total, the second pays or takes back the difference.
  const edit = async (change, payment) => {
    const url = `/api/account/orders/${orderId}/edit`;
    const body = {
      idempotencyKey: `qa-e2e-switch-${Date.now().toString(36)}${
        Math.random().toString(36).slice(2, 6)}`,
      lines: [{ sku: SKU.eggs, qty: DOZENS }],
      ...change,
      ...(payment && { payment }),
    };
    const first = await api.post(url, { data: body });
    const priced = await first.json();

    expect(priced.totals, JSON.stringify(priced)).toBeTruthy();

    const res = await api.post(url, {
      data: { ...body, claimedTotal: priced.totals.total },
    });

    expect(res.status(), await res.text()).toBe(200);

    return { priced, answer: await res.json() };
  };

  test("pickup to delivery: the fee is charged", async ({
    page, playwright, request, stockScope,
  }) => {
    const asked = new Date();

    await signIn(page, email);
    cookies = await page.context().cookies();
    await signedIn(playwright, stockScope);

    const before = await orderRecord(orderId);
    const { priced, answer } = await edit({
      customer: { phone: "4015550100" },
      fulfilment: {
        method: "delivery", date: await firstDate(request, "delivery"),
        delivery: {
          address1: "12 Test Road", town: "Scituate", zip: "02857",
          cooler: "On the porch",
        },
      },
    }, { method: "card", sourceId: NONCE.ok });

    expect(priced.totals).toMatchObject({
      deliveryFee: 500, total: PAID + 500,
    });
    expect(answer.difference).toBe(500);

    const record = await orderRecord(orderId);

    expect(record.fulfilment.method).toBe("delivery");
    expect(record.totals.total).toBe(PAID + 500);
    expect(record.payments.map((p) => p.amount)).toEqual([PAID, 500]);
    expect(record.edits.at(-1)).toMatchObject({ switched: true });
    // Square cannot change a fulfillment's type, so a new order carries
    // it.
    expect(record.square.fulfilmentOrderId).toBeTruthy();
    expect(record.square.fulfilmentOrderId)
      .not.toBe(before.square.fulfilmentOrderId || before.square.squareOrderId);
    expect(record.square.squareOutOfSync).toBeFalsy();

    await waitForMail({ to: email, subject: UPDATED, since: asked });
    await waitForMail({
      subject: new RegExp(`^Order changed: ${orderId}`), since: asked,
    });
  });

  test("delivery to pickup: the fee goes back", async ({
    playwright, request, stockScope,
  }) => {
    test.skip(!cookies, "Needs the sign-in from the test before.");

    await signedIn(playwright, stockScope);

    const asked = new Date();
    const before = await orderRecord(orderId);
    const { date, window } = await firstPickup(request);
    const { priced } = await edit({
      fulfilment: { method: "onfarm", date, onfarm: { window } },
    });

    expect(priced.totals).toMatchObject({ deliveryFee: 0, total: PAID });

    const record = await orderRecord(orderId);

    expect(record.fulfilment).toMatchObject({ method: "onfarm", date });
    expect(record.totals.total).toBe(PAID);
    expect(record.refunds.map((r) => [r.amount, r.source]))
      .toEqual([[500, "customer"]]);
    expect(record.refunds[0].squareRefundId).toBeTruthy();
    expect(record.square.fulfilmentOrderId)
      .not.toBe(before.square.fulfilmentOrderId);
    await waitForMail({ to: email, subject: UPDATED, since: asked });
  });
});
