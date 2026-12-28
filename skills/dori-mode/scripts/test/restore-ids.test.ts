import { afterEach, beforeEach, expect, test } from "bun:test";

import { closeLane, objectDone } from "../src/done-flow.ts";
import { restoreLanes } from "../src/restore.ts";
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

test("a lane never gets an id that another lane's record or the lead has, so nothing meant for those reaches it", async () => {
  const at = (id: string) => ({ pane: id, sessionRef: { runtime: "hc" as const, id } });
  const finished = lane(2, { status: "done-claimed", ...at("t1") });
  await w.register(lane(1), finished, lane(3, { status: "paused", ...at("t2") }), lane(4, at("t4")));
  const d = w.deps();
  const r = await restoreLanes({ ...d, config: { ...d.config, leadPane: "t3" } });
  expect(r.exitCode).toBe(0);
  const live = Object.entries(w.world.terminals).filter(([, t]) => t.state === "live");
  expect(live).toHaveLength(2); // the ones that got a taken id are closed again
  const ids = new Set(live.map(([id]) => id));
  for (const id of ["t1", "t2", "t3"]) expect(ids.has(id)).toBe(false);
  const sent = hcSent(w.world).length;
  await objectDone(d, finished, ["no PR"]);
  expect(hcSent(w.world)).toHaveLength(sent);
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
