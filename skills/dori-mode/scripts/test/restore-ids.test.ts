import { afterEach, beforeEach, expect, test } from "bun:test";

import { claimDone, closeLane, objectDone } from "../src/done-flow.ts";
import { freshnessTick } from "../src/freshness.ts";
import { pauseLane, resumeLane } from "../src/pause.ts";
import type { Lane } from "../src/registry.ts";
import { type RestoreDeps, restoreLanes } from "../src/restore.ts";
import { hcSent } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";
import { lane, plain, restoreWorld, type RestoreWorld } from "./restore-world.ts";

// hc counts its terminals from t1 again after a restart, so an old id can be someone else's by then.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

const own = (n: number) => ({ "dori.role": "lane", "dori.lane": `lane-${n}` });

test("an old id that is another lane's, the lead's or a person's terminal by now is left alone, and the lane comes back", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: own(9) });
  w.world.terminals["t72"] = hcTerm({ labels: { "dori.role": "lead" } });
  w.world.terminals["t73"] = hcTerm();
  await w.register(lane(1), lane(2), lane(3));
  const r = await restoreLanes(w.deps());
  expect(plain(r.lines).slice(0, 3)).toEqual(["OPENED lane-1", "OPENED lane-2", "OPENED lane-3"]);
  expect(["t71", "t72", "t73"].map((id) => w.world.terminals[id]?.state)).toEqual(["live", "live", "live"]);
});

// Every way that sends to a lane's terminal, closes it or finds a lane by it, for each lane restore does not open and each
// one who can have its old id by then.
const PATHS: Readonly<Record<string, (d: RestoreDeps, l: Lane) => Promise<unknown>>> = {
  objectDone: (d, l) => objectDone(d, l, ["no PR"]),
  claimDone: (d, l) => claimDone(d, l, "evidence"),
  pause: (d, l) => pauseLane(d, l, "wait"),
  resume: (d, l) => resumeLane(d, l, "go"),
  freshness: (d) => freshnessTick({ ...d, clock: { ...d.clock, now: () => d.clock.now() + 86_400_000 } }, "/home/test"),
  bySession: async (d, l) => expect((await d.registry.bySession({ runtime: "hc", id: "t1" }))?.key).not.toBe(l.key),
  close: (d, l) => closeLane(d, l, "done"),
};
const { session: _session, ...lost } = lane(2);
const KINDS: Readonly<Record<string, Lane>> = {
  paused: lane(2, { status: "paused" }),
  "done-claimed": lane(2, { status: "done-claimed" }),
  left: lost,
};
for (const holder of ["another lane", "a terminal without a label", "a role", "nobody"])
  for (const [kind, old] of Object.entries(KINDS))
    for (const [path, call] of Object.entries(PATHS))
      test(`${path} on a ${kind} lane reaches nobody when its old id is that of ${holder}`, async () => {
        const id = holder === "nobody" ? "t60" : "t1";
        if (holder === "a terminal without a label") w.world.terminals["t1"] = hcTerm();
        if (holder === "a role") w.world.terminals["t1"] = hcTerm({ labels: { "dori.role": "duty" } });
        await w.register(lane(1), { ...old, pane: id, sessionRef: { runtime: "hc", id } });
        const d = w.deps();
        await restoreLanes(d);
        if (holder === "another lane") expect((await d.registry.read("lane-1"))?.pane).toBe("t1");
        await d.registry.write({ ...((await d.registry.read("lane-1")) ?? lane(1)), lastReplyAt: 9e15 });
        const live = () => Object.entries(w.world.terminals).flatMap(([at, t]) => (t.state === "live" ? [at] : []));
        const before = { sent: hcSent(w.world).length, live: live() };
        const now = await d.registry.read("lane-2");
        if (!now) throw new Error("lane-2 is gone");
        await call(d, now);
        expect({ sent: hcSent(w.world).length, live: live() }).toEqual(before);
      });

test("a reopened lane does not get the id the lead had: briefs still name it", async () => {
  await w.register(lane(1));
  const d = w.deps();
  await restoreLanes({ ...d, config: { ...d.config, leadPane: "t1" } });
  expect((await d.registry.read("lane-1"))?.pane).toBe("t2");
  expect(w.world.terminals["t1"]?.state).not.toBe("live");
});

test("closing a done lane does not end a terminal that is a role's or a person's by now", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.role": "duty" } });
  w.world.terminals["t72"] = hcTerm();
  const d = w.deps();
  const said = async (n: number) => (await closeLane(d, lane(n), "done")).lines.join();
  expect(await said(1)).toContain("pane t71 is duty now: not closed");
  expect(await said(2)).toContain("pane t72 is a terminal dori did not open now: not closed");
  expect(["t71", "t72"].map((id) => w.world.terminals[id]?.state)).toEqual(["live", "live"]);
});
