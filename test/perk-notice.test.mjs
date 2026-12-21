// The perk email's notice on the record (#1099, lib/perk-notice.mjs),
// beyond what test/perk-email.test.mjs holds it to.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addInvite, finishInvite, linkRecord, listInvites,
} from "../netlify/functions/lib/invites.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  withholdCustomerEmail,
} from "../netlify/functions/lib/payments.mjs";
import { tellPerks } from "../netlify/functions/lib/perk-notice.mjs";
import { addPerk, removePerk } from "../netlify/functions/lib/perks.mjs";
import {
  getCustomer, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const PAT = "pat.example@example.com";
const now = new Date("2026-12-22T15:00:00.000Z");
const env = { URL: "https://x" };
const HOUR = 60 * 60_000;

const capture = (t) => {
  const lines = [];

  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, (...args) => {
      lines.push(args.map(String).join(" "));
    });
  }

  return lines;
};

const account = async (perks = []) => {
  const stores = testStores();

  await saveCustomer(stores, {
    email: PAT, firstName: "Pat", lastName: "Example", perks,
  });

  return stores;
};

const noticeOf = async (stores) => (await getCustomer(stores, PAT))
  .perkNotice;

test("a grant made with tell: false opens no notice", async () => {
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
    const failing = async (m) => {
      sent.push(m);
      throw new Error("mail is down");
    };

    await addPerk(stores, PAT, "friends", { now });
    assert.equal(await tellPerks(stores, PAT, { now, env, mail }), 0,
      "not due yet");
    await assert.rejects(tellPerks(stores, PAT, {
      now, env, mail: failing, force: true,
    }), /mail is down/);
    assert.notEqual(await noticeOf(stores), undefined, "left open");
    assert.equal(await tellPerks(stores, PAT, {
      now, env, mail, force: true,
    }), 1);
    assert.equal(await noticeOf(stores), undefined);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].idempotencyKey, sent[0].idempotencyKey,
      "the resend keeps its key");
    assert.match(sent[0].idempotencyKey, /^perk-added\/[A-Za-z0-9_-]{43}\//);
    assert.ok(!sent[0].idempotencyKey.includes(PAT), "no address in it");
  });

// The perk emails one jobs run sends at `when`.
const perkMailAt = async (stores, when) => {
  const sent = [];

  await runJobs(stores, {
    env: { ...env, PICKUP_SCHEDULE: process.env.PICKUP_SCHEDULE },
    mail: async (m) => {
      sent.push(m);

      return { id: `m${sent.length}`, driver: "test" };
    },
    now: when, realNow: when,
  });

  return sent.filter((m) => [m.to].flat().includes(PAT)
    && /perk/i.test(m.subject || ""));
};

test("an invite's perk opens no notice, and no jobs run tells it",
  async (t) => {
    capture(t);

    const stores = await account();
    const made = await addInvite(stores, "friends", { now, env });
    const [invite] = (await listInvites(stores, { now }))
      .filter((r) => r.id === made.id);

    await finishInvite(stores, PAT, linkRecord(invite), { now, env });
    assert.deepEqual((await getCustomer(stores, PAT)).perks
      .map((p) => p.type), ["friends"], "the invite granted the perk");
    assert.equal(await noticeOf(stores), undefined);
    assert.deepEqual(await perkMailAt(stores, new Date(+now + HOUR)), []);
  });

test("a notice closed with nothing to tell is logged, the address masked",
  async (t) => {
    const lines = capture(t);
    const stores = await account();

    await addPerk(stores, PAT, "friends", { now });
    await removePerk(stores, PAT, "friends", { now: new Date(+now + 1000) });
    assert.equal(await tellPerks(stores, PAT, {
      now, env, force: true, by: "james", mail: async () => {},
    }), 0);
    assert.equal(await noticeOf(stores), undefined);

    const closed = lines.filter((l) => l.includes("perk.notice_closed"))
      .map((l) => JSON.parse(l));

    assert.equal(closed.length, 1);
    assert.equal(closed[0].account, maskEmail(PAT));
    assert.equal(closed[0].by, "james");
    assert.equal(closed[0].emailed, false);
    assert.equal(closed[0].before.since, now.toISOString());
    assert.equal(closed[0].after, null);
    assert.doesNotMatch(lines.join("\n"), /pat\.example@example\.com/i);
  });

test("the email's start day is judged on the day it is sent",
  async (t) => {
    capture(t);

    const later = new Date("2030-01-10T15:00:00.000Z");
    const told = async (start) => {
      const stores = await account();
      const sent = [];

      await addPerk(stores, PAT, "friends", { now: later, start });
      await tellPerks(stores, PAT, {
        now: later, env, force: true, mail: async (m) => sent.push(m),
      });

      return sent[0].text;
    };

    assert.match(await told("2030-01-11"), /January 11, 2030/);
    assert.doesNotMatch(await told("2030-01-10"), /January 10, 2030/,
      "a perk starting that day has begun");
  });

// A grant made under `bin/nff --no-email`, which withholds customer
// email for the one command. The jobs that run later run without it.
const quietGrant = async (stores, type, when = now) => {
  withholdCustomerEmail(true);
  try {
    await addPerk(stores, PAT, type, { now: when });
  } finally {
    withholdCustomerEmail(false);
  }
};

test("--no-email with --now sends no perk email, then or later",
  async (t) => {
    capture(t);

    const stores = await account();
    const sent = [];

    withholdCustomerEmail(true);
    try {
      await addPerk(stores, PAT, "friends", { now });
      assert.equal(await tellPerks(stores, PAT, {
        now, env, force: true, mail: async (m) => sent.push(m),
      }), 0);
    } finally {
      withholdCustomerEmail(false);
    }
    assert.deepEqual(sent, [], "nothing at once");
    assert.deepEqual(await perkMailAt(stores, new Date(+now + HOUR)), [],
      "nothing from the jobs");
  });

test("--no-email without --now opens no notice the jobs send",
  async (t) => {
    capture(t);

    const stores = await account();

    await quietGrant(stores, "friends");
    assert.equal(await noticeOf(stores), undefined);
    assert.deepEqual(await perkMailAt(stores, new Date(+now + HOUR)), []);
  });

test("a perk added under --no-email is left out of an open notice",
  async (t) => {
    capture(t);

    const stores = await account();

    await addPerk(stores, PAT, "free-delivery", { now });
    await quietGrant(stores, "minimum-waived", new Date(+now + 1000));

    const sent = await perkMailAt(stores, new Date(+now + HOUR));

    assert.equal(sent.length, 1, "the earlier perk is still told");
    assert.match(sent[0].text, /Free delivery/);
    assert.doesNotMatch(sent[0].text, /minimum/i);
  });
