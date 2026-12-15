// The criteria test of #1049's second item (Release tools: hotfix's
// spare branch), written from its criterion before any implementation
// (2026-12-15). The implementer may change how it runs, never what it
// expects (~/.claude/CLAUDE.md, "Tests and implementation come from
// different agents"). The harness is test/hotfix-world.mjs.
//
// Read here: the commit "hotfix start pushed" to `hotfix/rebuilt` is
// the one the first `hotfix finish` pushed there, since that run is the
// one that pushes the branch. The second `finish` is the one that
// refuses.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PLAIN, head, land, ok, refs, refused, run, world,
} from "./hotfix-world.mjs";
import { addTo } from "./rebase-staging-world.mjs";

const REBUILT = "hotfix/rebuilt";

describe("hotfix's spare branch (#1049)", () => {
  it("2. hotfix finish refuses unless hotfix/rebuilt on origin is exactly "
    + "the commit hotfix start pushed. A commit added to that branch on "
    + "origin after start is refused, with nothing pushed, and the "
    + "refusal names both commits", async () => {
    const t = await world();

    ok(await run(t, "start"));
    await land(t, ...PLAIN);
    ok(await run(t, "finish"));

    const pushed = await head(t.o, REBUILT);
    const added = await addTo(t, REBUILT);
    const before = await refs(t.o);
    const r = await run(t, "finish");

    refused(r);
    assert.deepEqual(r.pushes, [], "pushes nothing");
    assert.deepEqual(await refs(t.o), before, "no ref moved");
    assert.ok(r.error.message.includes(pushed.slice(0, 7)),
      "names the commit the first run pushed");
    assert.ok(r.error.message.includes(added.slice(0, 7)),
      "names the commit added after it");
  });
});
