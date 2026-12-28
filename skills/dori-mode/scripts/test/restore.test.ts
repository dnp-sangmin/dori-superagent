import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

import { restoreLanes } from "../src/restore.ts";
import type { Runner } from "../src/run.ts";
import { hcSent } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";
import { lane, restoreWorld, type RestoreWorld, sid } from "./restore-world.ts";

// After a reboot every terminal is gone while the registry still names the lanes in them. One run brings each lane back
// in its own session and wakes it once; the login unit and the periodic check may both run it.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

test("every lane comes back in its own session and is woken once, however often restore runs", async () => {
  await w.register(...[1, 2, 3, 4].map((n) => lane(n, { model: "m1" })));

  const first = await restoreLanes(w.deps());
  const second = await restoreLanes(w.deps());

  expect(first.exitCode).toBe(0);
  expect(w.starts().sort()).toEqual([1, 2, 3, 4].map((n) => `omo --model m1 --session ${sid(n)}`));
  expect(w.wakes()).toHaveLength(4);
  expect(second.lines.map((l) => l.split(" ")[0])).toEqual(["LIVE", "LIVE", "LIVE", "LIVE"]);
  const stored = await w.deps().registry.read("lane-1");
  expect(stored).toMatchObject({ session: sid(1), sessionRef: { runtime: "hc" }, pane: stored?.sessionRef?.id });
  expect(stored?.history?.at(-1)?.note).toBe(`reopened in hc:${stored?.pane}`);
});

test("a lane that is alive, paused, finished or closed is not spoken to", async () => {
  w.world.terminals["t71"] = hcTerm();
  w.hands.table = `901 900 omo --session ${sid(1)}`;
  await w.register(
    lane(1),
    lane(2, { status: "paused" }),
    lane(3, { status: "done-claimed" }),
    lane(4, { status: "closed" }),
  );

  const r = await restoreLanes(w.deps());

  expect(r.lines.toSorted()).toEqual(
    [
      "LIVE lane-1 hc:t71",
      "SKIPPED lane-3 is done-claimed",
      "SKIPPED lane-2 is paused and has no agent; dori restore --paused opens it",
    ].toSorted(),
  );
  expect(w.starts()).toEqual([]);

  const asked = await restoreLanes(w.deps(), { paused: true });
  expect(asked.lines).toContain("REOPENED lane-2 hc:t2 paused, so not woken");
  expect(w.wakes()).toEqual([]);
  expect(w.starts()).toHaveLength(1);
});

test("an old id that now holds another lane's agent does not pass for this lane", async () => {
  w.world.terminals["t71"] = hcTerm({ pid: 900 });
  w.hands.table = `900 1 zsh\n901 900 omo --model m --session ${sid(9)}`;
  await w.register(lane(1), lane(9, { pane: "t71", sessionRef: { runtime: "hc", id: "t71" } }));

  expect((await restoreLanes(w.deps())).lines).toEqual(["LIVE lane-9 hc:t71", "WOKEN lane-1 hc:t2"]);
});

test("a live terminal in a session the registry does not know is left alone, unless its first message names the lane", async () => {
  w.world.terminals["t71"] = hcTerm({ pid: 900 });
  w.hands.table = `900 1 zsh\n901 900 omo --model m --session ${sid(5)}`;
  await w.register(lane(1));

  const unknown = await restoreLanes(w.deps());
  w.sessionFile(5, "You are the lane-1 lane; report as the brief says.");
  const named = await restoreLanes(w.deps());

  expect(unknown.exitCode).toBe(1);
  expect(unknown.lines[0]).toStartWith("MISMATCH lane-1 hc:t71 ");
  expect(named).toEqual({ exitCode: 0, lines: ["LIVE lane-1 hc:t71"] });
  expect(w.starts()).toEqual([]);
});

test("a runtime that cannot answer for a lane is doubt, not a dead lane", async () => {
  await w.register(lane(1));
  const base = w.deps();
  let asked = 0;
  const run: Runner = async (argv, opts) =>
    argv[2] === "ls" && ++asked > 1 ? { code: 5, out: "", err: "unavailable" } : base.run(argv, opts);

  const r = await restoreLanes({ ...base, run });

  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("UNREADABLE lane-1 hc:t71: ");
  expect(w.starts()).toEqual([]);
});

test("a session still running somewhere else is never opened a second time", async () => {
  w.hands.table = `901 1 omo --model m --session ${sid(1)}`;
  await w.register(lane(1));

  const r = await restoreLanes(w.deps());

  expect(r).toEqual({ exitCode: 1, lines: ["ELSEWHERE lane-1 still runs as pid 901, not in hc:t71; left alone"] });
  expect(w.starts()).toEqual([]);
});

test("a run killed right after its wake text went out does not send it again", async () => {
  await w.register(lane(1));
  w.hands.dieAfterSend = true;
  await restoreLanes(w.deps());
  w.hands.dieAfterSend = false;
  w.sessionFile(1, w.wakes()[0] ?? "");

  const r = await restoreLanes(w.deps());

  expect(r.lines).toEqual(["WOKEN lane-1 hc:t1 by an earlier run"]);
  expect(w.wakes()).toHaveLength(1);
});

test("a wake text that never arrived is sent by the next run", async () => {
  await w.register(lane(1));
  w.hands.dieAfterSend = true;
  await restoreLanes(w.deps());
  w.hands.dieAfterSend = false;
  w.sessionFile(1, "You are the lane-1 lane; report as the brief says.");
  for (const t of Object.values(w.world.terminals)) t.status = { state: "idle", app: "omo" };
  w.world.calls.length = 0;

  expect((await restoreLanes(w.deps())).lines).toEqual(["WOKEN lane-1 hc:t1"]);
});

test("a lane whose record holds no session is found by its first message, and one that cannot be found is named", async () => {
  const { session: _none, ...unrecorded } = lane(1);
  await w.register(unrecorded, { ...unrecorded, key: "lane-2", pane: "t72", sessionRef: { runtime: "hc", id: "t72" } });
  w.sessionFile(1, "You are the lane-1 lane; report as the brief says.");

  const r = await restoreLanes(w.deps());

  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("NO_SESSION lane-2 ");
  expect(w.starts()).toEqual([expect.stringContaining(`--session ${sid(1)}`)]);
});

test("two lanes recorded with one session each get the one that names them, and never share it", async () => {
  await w.register(lane(1), lane(2, { session: sid(1) }), lane(3, { session: sid(1) }));
  w.sessionFile(1, "You are the lane-1 lane; report as the brief says.");
  w.sessionFile(2, "You are the lane-2 lane; report as the brief says.");

  const r = await restoreLanes(w.deps());

  expect(
    w
      .starts()
      .map((s) => s.split(" ").at(-1))
      .sort(),
  ).toEqual([sid(1), sid(2)]);
  expect(r.lines[0]).toStartWith("NO_SESSION lane-3 ");
});

test("the lead hears once what came back, and nothing from a run that found every lane in place", async () => {
  w.world.terminals["t60"] = hcTerm();
  await w.register(lane(1));
  const d = w.deps();
  const withLead = { ...d, config: { ...d.config, leadPane: "t60" } };
  await restoreLanes(withLead);
  await restoreLanes(withLead);
  const told = hcSent(w.world).filter((text) => text.startsWith("[DORI]"));
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("1 lanes are back in their own sessions, 0 need a look");
});

test("two runs at once open each lane once", async () => {
  await w.register(...[1, 2, 3, 4].map((n) => lane(n)));
  const [a, b] = await Promise.all([restoreLanes(w.deps()), restoreLanes(w.deps())]);
  expect([a.exitCode, b.exitCode].sort()).toEqual([0, 1]);
  expect([...a.lines, ...b.lines]).toContain("RUNNING another dori restore is at work in this home");
  expect(w.starts()).toHaveLength(4);
});

test("an agent that nothing ties to the lane is doubt, not a live lane; the lead in a reused id is not the lane", async () => {
  w.world.terminals["t71"] = hcTerm();
  w.hands.table = "901 900 omo --model m";
  await w.register(lane(1));
  const d = w.deps();

  const unknown = await restoreLanes(d);
  const lead = await restoreLanes({ ...d, config: { ...d.config, leadPane: "t71" } });

  expect(unknown).toMatchObject({ exitCode: 1 });
  expect(unknown.lines[0]).toStartWith("MISMATCH lane-1 hc:t71 runs an agent nothing ties");
  expect(lead.lines[0]).toStartWith("WOKEN lane-1 hc:t2");
});

test("a lane file torn by the crash is named, and the other lanes come back", async () => {
  await w.register(lane(1));
  writeFileSync(w.deps().registry.path("lane-2"), '{"key":"lane-2","ti');
  const r = await restoreLanes(w.deps());
  expect(r.exitCode).toBe(1);
  expect(r.lines.at(-1)).toBe("WOKEN lane-1 hc:t1");
});

test("a lane closed after the plan was made stays closed", async () => {
  await w.register(...[1, 2, 3, 4].map((n) => lane(n)));
  const d = w.deps();
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "run") await d.registry.write(lane(4, { status: "closed" }));
    return d.run(argv, opts);
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.lines).toContain("FAILED lane-4 was closed meanwhile");
  expect((await d.registry.read("lane-4"))?.status).toBe("closed");
});

test("a session known only by its start time is not opened", async () => {
  await w.register(lane(1, { sessionVia: "start-time" }));
  expect((await restoreLanes(w.deps())).lines[0]).toStartWith("NO_SESSION lane-1 ");
});

test("where new lanes open in an omo host, a terminal lane is reopened on its own runtime", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const r = await restoreLanes({ ...d, config: { ...d.config, laneRuntime: "omo-host" } });
  expect(r.lines).toEqual(["WOKEN lane-1 hc:t1"]);
});

test("a machine that stays busy delays the next lanes but never keeps them down", async () => {
  await w.register(lane(1));
  let looks = 0;
  const cpuPressure = () => {
    looks++;
    expect(w.starts()).toEqual([]);
    return "some avg10=99.00 avg60=80.00 avg300=50.00 total=1";
  };
  const r = await restoreLanes(w.deps({ cpuPressure }));
  expect(looks).toBeGreaterThan(10);
  expect(r.lines).toEqual(["WOKEN lane-1 hc:t1"]);
});

test("a dry run names what it would open and changes nothing", async () => {
  await w.register(lane(1));
  const before = readFileSync(w.deps().registry.path("lane-1"), "utf8");

  const r = await restoreLanes(w.deps(), { dryRun: true });

  expect(r).toEqual({ exitCode: 0, lines: [`WOULD_OPEN lane-1 session=${sid(1)}`] });
  expect(readFileSync(w.deps().registry.path("lane-1"), "utf8")).toBe(before);
  expect(readdirSync(w.state.dir)).toEqual(["lanes"]);
  expect(w.world.calls.filter((c) => c[2] === "run")).toEqual([]);
});
