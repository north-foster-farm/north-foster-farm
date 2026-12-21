// The perk email's notice on the record (#1099, lib/perk-notice.mjs),
// beyond what test/perk-email.test.mjs holds it to.

import assert from "node:assert/strict";
import { test } from "node:test";

import { tellPerks } from "../netlify/functions/lib/perk-notice.mjs";
import { addPerk, removePerk } from "../netlify/functions/lib/perks.mjs";
import {
  getCustomer, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const PAT = "pat.example@example.com";
const now = new Date("2026-12-22T15:00:00.000Z");
const env = { URL: "https://x" };

const account = async (perks = []) => {
  const stores = testStores();

  await saveCustomer(stores, {
    email: PAT, firstName: "Pat", lastName: "Example", perks,
  });

  return stores;
};

const noticeOf = async (stores) => (await getCustomer(stores, PAT))
  .perkNotice;

test("a perk gained through an invite opens no notice", async () => {
  const stores = await account();

  await addPerk(stores, PAT, "friends", { now, tell: false });
  assert.equal(await noticeOf(stores), undefined);
});

test("a removal alone opens no notice", async () => {
  const stores = await account();

  await addPerk(stores, PAT, "friends", { now, tell: false });
  await removePerk(stores, PAT, "friends", { now });
  assert.equal(await noticeOf(stores), undefined);
});

test("a perk from before the email has no notice, and is never told",
  async () => {
    const stores = await account([{
      type: "free-delivery", start: "2026-01-01", end: null,
      setBy: "james", setAt: "2026-01-01T12:00:00.000Z",
    }]);
    const sent = [];

    assert.equal(await tellPerks(stores, PAT, {
      now, env, force: true, mail: async (m) => sent.push(m),
    }), 0);
    assert.deepEqual(sent, []);
  });

test("the told notice leaves the record, and a resend keeps its key",
  async () => {
    const stores = await account();
    const sent = [];
    const mail = async (m) => sent.push(m);

    await addPerk(stores, PAT, "friends", { now });
    assert.equal(await tellPerks(stores, PAT, { now, env, mail }), 0,
      "not due yet");
    assert.equal(await tellPerks(stores, PAT, {
      now, env, mail, force: true,
    }), 1);
    assert.equal(await noticeOf(stores), undefined);
    assert.match(sent[0].idempotencyKey, /^perk-added\/[A-Za-z0-9_-]{43}\//);
    assert.ok(!sent[0].idempotencyKey.includes(PAT), "no address in it");
  });
