import { afterEach, beforeEach, expect, test } from "bun:test";

import { closeLane, objectDone } from "../src/done-flow.ts";
import { giveUpIds } from "../src/hc-labels.ts";
import { adoptLane } from "../src/launch-adopt.ts";
import { restoreLanes } from "../src/restore.ts";
import { syncRegistry } from "../src/sync.ts";
import { hcSent } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";
import { lane, restoreWorld, type RestoreWorld, sid } from "./restore-world.ts";

// Whose terminal it is: hc gives old ids out again after a restart, and an adopted one keeps the label it was opened with.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

test("closing a lane never ends a terminal that is labelled as another lane's", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.role": "lane", "dori.lane": "lane-9" } });
  const d = w.deps();
  await w.register(lane(1));
  const r = await closeLane(d, lane(1), "done");
  expect(r.closed).toBe(true);
  expect(r.lines.join()).toContain("pane t71 is lane lane-9 now: not closed");
  expect(w.world.terminals["t71"]?.state).toBe("live");
});

test("closing a lane ends neither a role's nor the lead's terminal, nor one hc cannot tell of", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.role": "duty" } });
  w.world.terminals["t72"] = hcTerm();
  w.world.terminals["t73"] = hcTerm();
  const d = w.deps();
  const run: typeof d.run = async (argv, opts) =>
    argv[2] === "get" && argv[3] === "t73" ? { code: 5, out: "", err: "unavailable" } : d.run(argv, opts);
  const deps = { ...d, run, config: { ...d.config, leadPane: "t72" } };
  const said = async (n: number) => (await closeLane(deps, lane(n), "done")).lines.join();
  expect(await said(1)).toContain("pane t71 is duty now: not closed");
  expect(await said(2)).toContain("pane t72 is the lead's: not closed");
  expect(await said(3)).toContain("pane t73 could not be looked at (hc:t73: unavailable): not closed");
  expect(["t71", "t72", "t73"].map((id) => w.world.terminals[id]?.state)).toEqual(["live", "live", "live"]);
});

test("an adopted terminal that still has the label of a closed lane is the adopter's to close", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.role": "lane", "dori.lane": "lane-9" } });
  await w.register(lane(1), lane(9, { status: "closed" }));
  await closeLane(w.deps(), lane(1), "done");
  expect(w.world.terminals["t71"]?.state).not.toBe("live");
});

test("a terminal adopted with a label this registry does not know stays the lane's, for restore and for close", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.lane": "from-elsewhere" } });
  w.world.terminals["t72"] = hcTerm({ labels: { "dori.lane": "older" }, pid: 910 });
  w.hands.table = `910 1 zsh\n911 910 omo --session ${sid(2)}`;
  const d = w.deps();
  await adoptLane(d, {
    key: "lane-1",
    title: "t",
    brief: "/b.md",
    done: "merged acme/app#1",
    cwd: "/repo",
    pane: "hc:t71",
  });
  const adopted = await d.registry.read("lane-1");
  expect(adopted?.adoptedLabel).toBe("from-elsewhere");
  // Adopted before the label was written down: its own session in that terminal says whose it is.
  await w.register(lane(2));
  await giveUpIds(d);
  expect((await d.registry.read("lane-2"))?.sessionRef?.id).toBe("t72");
  w.world.terminals["t73"] = hcTerm({ labels: { "dori.role": "duty" } });
  const former = await adoptLane(d, {
    key: "lane-3",
    title: "t",
    brief: "/b.md",
    done: "merged acme/app#1",
    pane: "hc:t73",
  });
  if (!adopted) throw new Error("lane-1 was not written");
  for (const one of [adopted, former]) await closeLane(d, one, "done");
  expect(["t71", "t73"].map((id) => w.world.terminals[id]?.state)).not.toContain("live");
});

test("a restored lane that has the lead's old id is closed; a terminal dori did not open is not", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.role": "lane", "dori.lane": "lane-1" } });
  w.world.terminals["t72"] = hcTerm();
  const d = w.deps();
  const deps = { ...d, config: { ...d.config, leadPane: "t71" } };
  await closeLane(deps, lane(1, { model: "m1" }), "done");
  const other = await closeLane(deps, lane(2, { model: "m1" }), "done");
  expect(["t71", "t72"].map((id) => w.world.terminals[id]?.state === "live")).toEqual([false, true]);
  expect(other.lines.join()).toContain("pane t72 is another program now: not closed");
});

test("a lane closed while its id is being looked at stays closed", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.role": "duty" } });
  await w.register(lane(1, { status: "done-claimed" }));
  const d = w.deps();
  const run: typeof d.run = async (argv, opts) => {
    if (argv[2] === "get") await d.registry.write(lane(1, { status: "closed" }));
    return d.run(argv, opts);
  };
  await giveUpIds({ ...d, run });
  expect(await d.registry.read("lane-1")).toMatchObject({ status: "closed", pane: "t71" });
});

test("an objection is not typed into a terminal that is another lane's by now", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.lane": "lane-9" } });
  await w.register(lane(1, { status: "done-claimed" }));
  expect(await objectDone(w.deps(), lane(1, { status: "done-claimed" }), ["no PR"])).toBe(
    "LANE_NOT_DONE lane-1 no PR; not delivered: pane t71 is lane lane-9 now, dori restore tells the lane",
  );
  expect(hcSent(w.world)).toEqual([]);
  expect((await w.deps().registry.read("lane-1"))?.objection?.reasons).toEqual(["no PR"]);
});

test("an adopted lane that was reopened does not claim an unlabelled terminal that has its id later", async () => {
  await w.register(lane(1, { adoptedLabel: "" }));
  const d = w.deps();
  await restoreLanes(d);
  const moved = await d.registry.read("lane-1");
  if (!moved?.sessionRef) throw new Error("lane-1 was not reopened");
  w.world.terminals[moved.sessionRef.id] = hcTerm();
  w.hands.table = "1 0 /sbin/init";
  await closeLane(d, moved, "done");
  expect(w.world.terminals[moved.sessionRef.id]?.state).toBe("live");
});

test("sync after a restart does not take the session of whoever has the lane's old id, and the lane comes back", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.role": "duty" }, pid: 900 });
  w.hands.table = `900 1 zsh\n901 900 omo --model m --session ${sid(9)}`;
  await w.register(lane(1, { model: "m1" }));
  const d = w.deps();
  const { drift } = await syncRegistry(d, true);
  expect(drift).toContain("lane-1: its terminal t71 is not its own any more (duty)");
  expect((await d.registry.read("lane-1"))?.session).toBe(sid(1));
  // An older dori had written it down all the same.
  await d.registry.write(
    lane(2, {
      model: "m1",
      session: sid(9),
      sessionVia: "argv",
      pane: "t71",
      sessionRef: { runtime: "hc", id: "t71" },
    }),
  );
  await closeLane(
    d,
    lane(2, { model: "m1", session: sid(9), sessionVia: "argv", sessionRef: { runtime: "hc", id: "t71" } }),
    "done",
  );
  expect(w.world.terminals["t71"]?.state).toBe("live");
  expect((await restoreLanes(d)).lines).toContain("WOKEN lane-1 hc:t2");
});

test("a lane adopted earlier, under a label nobody knows, keeps its id while an agent runs there", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.lane": "from-elsewhere" } });
  await w.register(lane(1));
  const d = w.deps();
  await giveUpIds(d);
  expect((await d.registry.read("lane-1"))?.sessionRef?.id).toBe("t71");
});
