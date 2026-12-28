import { afterEach, beforeEach, expect, test } from "bun:test";

import { restoreLanes } from "../src/restore.ts";
import { done, herdr, inPane, restoreWorld, type RestoreWorld, sessionPath } from "./restore-world.ts";

// herdr keeps its pane ids over a restart and reopens the agents itself, as a bare `omo --session <file>`.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

test("an omo that herdr brought back without the lane's flags is closed before the lane opens with them", async () => {
  await w.register(inPane(1, "w1:p1"), inPane(2, "w1:p2"));
  const d = herdr(w, [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}` }, { id: "w1:p2" }]);

  const first = await restoreLanes(d);
  const second = await restoreLanes(d);

  expect({ ...first, lines: first.lines.sort() }).toEqual({
    exitCode: 0,
    lines: ["WOKEN lane-1 herdr:w1:p51", "WOKEN lane-2 herdr:w1:p52"],
  });
  expect(second.lines).toEqual(["LIVE lane-1 herdr:w1:p51", "LIVE lane-2 herdr:w1:p52"]);
  expect(done(w, "close").sort()).toEqual(["w1:p1", "w1:p2"]);
  const order = w.world.calls.filter((c) => c[2] === "close" || c[2] === "run").map((c) => `${c[2]} ${c[3]}`);
  expect(order.indexOf("close w1:p1")).toBeLessThan(order.indexOf("run w1:p51"));
});

test("a lane that runs with its flags is left alone, though its session was opened by a path", async () => {
  await w.register(inPane(1, "w1:p1"));
  const r = await restoreLanes(
    herdr(w, [{ id: "w1:p1", cmd: `/x/omo --no-ask-user --model m --session ${sessionPath(1)}` }]),
  );
  expect(r).toEqual({ exitCode: 0, lines: ["LIVE lane-1 herdr:w1:p1"] });
  expect(done(w, "close")).toEqual([]);
});

test("a bare omo in the middle of a turn is named and not closed", async () => {
  await w.register(inPane(1, "w1:p1"));
  const r = await restoreLanes(
    herdr(w, [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}`, status: "working" }]),
  );
  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("BARE lane-1 herdr:w1:p1 ");
  expect(done(w, "close")).toEqual([]);
});

test("a lane whose run was cut off while its omo was starting is waited for and woken by the next run", async () => {
  await w.register(inPane(1, "w1:p1"));
  const slow = { start: true };
  const d = herdr(w, [{ id: "w1:p1" }], slow);
  const cut = async () => {
    throw new Error("killed here");
  };
  await restoreLanes({ ...d, clock: { ...d.clock, sleep: cut } });
  const shows = async () => {
    slow.start = false;
  };

  const next = await restoreLanes({ ...d, clock: { ...d.clock, sleep: shows } });

  expect(next).toEqual({ exitCode: 0, lines: ["WOKEN lane-1 herdr:w1:p51"] });
  expect(done(w, "run")).toHaveLength(1);
});

test("an agent herdr only remembers after its restart is not a live lane, and a pane it cannot read yet is looked at again", async () => {
  await w.register(inPane(1, "w1:p1"), inPane(2, "w1:p2"));
  const d = herdr(w, [
    { id: "w1:p1", remembered: true },
    { id: "w1:p2", remembered: true },
  ]);
  let unreadable = 3;
  const run: typeof d.run = async (argv, opts) =>
    argv[2] === "process-info" && argv[4] === "w1:p2" && unreadable-- > 0
      ? { code: 1, out: "", err: "timeout" }
      : d.run(argv, opts);

  const r = await restoreLanes({ ...d, run });

  expect({ ...r, lines: r.lines.sort() }).toEqual({
    exitCode: 0,
    lines: ["WOKEN lane-1 herdr:w1:p51", "WOKEN lane-2 herdr:w1:p52"],
  });
});

test("a bare omo that starts a turn after the plan was made is not closed", async () => {
  await w.register(inPane(1, "w1:p1"));
  const pane = { id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}`, status: "idle" };
  const d = herdr(w, [pane]);
  const run: typeof d.run = async (argv, opts) => {
    if (argv[2] === "create") pane.status = "working";
    return d.run(argv, opts);
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("FAILED lane-1 BARE in herdr:w1:p1 and working");
  expect(done(w, "close")).not.toContain("w1:p1");
});
