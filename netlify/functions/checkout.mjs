// GET /api/checkout/config: what the order page needs to load the
// payment SDKs. Public values only, per deploy context: the Square
// application id and location for the Web Payments SDK, the PayPal
// client id for the Venmo button. A processor that is not configured
// is null, and the page leaves its buttons out. `off` is true where
// none is configured because the deploy is a preview: the page then
// says payments are switched off there, not that they are broken.
//
// No same-site check (lib/auth.mjs, sameSite): this one GET changes
// nothing and reads no session, so another site gains nothing by it.

import { json } from "./lib/http.mjs";
import { withLog } from "./lib/with-log.mjs";
import { clientConfig as paypalConfig } from "./lib/paypal.mjs";
import { paymentsOff } from "./lib/payments.mjs";
import { clientConfig as squareConfig } from "./lib/square.mjs";

export const handle = async (req, { env = process.env } = {}) => json(200, {
  square: squareConfig(env),
  paypal: paypalConfig(env),
  ...(paymentsOff(env) ? { off: true } : {}),
});

export default withLog("checkout", async (req) => handle(req));

export const config = {
  path: "/api/checkout/config",
  method: "GET",
};
