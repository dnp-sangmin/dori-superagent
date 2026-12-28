import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { closeLane, objectDone } from "../src/done-flow.ts";
import { giveUpIds } from "../src/hc-labels.ts";
import { adoptLane } from "../src/launch-adopt.ts";
import { restoreLanes } from "../src/restore.ts";
import { systemBootId } from "../src/restore-state.ts";
import { run as realRun } from "../src/run.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { hcSent } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";
import { lane, plain, restoreWorld, type RestoreWorld, sid } from "./restore-world.ts";

// hc counts its terminals from t1 again after a restart, so an id in the registry can name someone else's terminal.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

test("a done lane whose old id went to a reopened lane gives it up, and closing it leaves that lane alone", async () => {
  await w.register(lane(1), lane(2, { status: "done-claimed", pane: "t1", sessionRef: { runtime: "hc", id: "t1" } }));
  const d = w.deps();
  await restoreLanes(d);
  const done = await d.registry.read("lane-2");
  expect(done?.sessionRef).toBeUndefined();
  expect(done?.history?.at(-1)?.note).toBe("its terminal hc:t1 is gone; lane lane-1 has that id now");
  expect((await d.registry.read("lane-1"))?.sessionRef?.id).toBe("t1");
  // Its claim did not hold: open again, it has no terminal to look at, only its session.
  if (!done) throw new Error("lane-2 is gone from the registry");
  await d.registry.write({ ...done, status: "not-done" });
  const again = await restoreLanes(d);
  expect(again.exitCode).toBe(0);
  expect(plain(again.lines)).toEqual(["LIVE lane-1", "WOKEN lane-2"]);
  expect(w.starts().filter((line) => line.includes(sid(2)))).toHaveLength(1);
});

test("an open lane without a terminal on record is left alone while its agent runs somewhere", async () => {
  const { sessionRef: _ref, pane: _pane, ...bare } = lane(1);
  await w.register(bare);
  w.hands.table += `\n900 1 omo --session ${sid(1)}`;
  const r = await restoreLanes(w.deps());
  expect(r.lines).toEqual([
    "ELSEWHERE lane-1 still runs as pid 900, in a terminal the registry does not name; left alone",
  ]);
  expect(w.starts()).toEqual([]);
});

test("a lane whose model was never written down keeps the one of its session", async () => {
  await w.register(lane(1), lane(2, { model: "acme/m2" }));
  await restoreLanes(w.deps());
  const flags = (n: number) => /--model '?([^' ]+)/.exec(w.starts().find((line) => line.includes(sid(n))) ?? "")?.[1];
  expect([flags(1), flags(2)]).toEqual([undefined, "acme/m2"]);
});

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

test("a session kept in another folder than the lane's is named and left alone", async () => {
  const dir = sessionDirFor(join(w.state.dir, "sessions"), "/elsewhere");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `2026-01-01T11-30-00-000Z_${sid(1)}.jsonl`), "{}\n");
  await w.register(lane(1));
  const r = await restoreLanes(w.deps());
  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("WRONG_FOLDER lane-1 is recorded in /repo");
  expect(w.starts()).toEqual([]);
});

test("an agent that comes up at a prompt is named with its state at once, and its terminal stays", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const run: typeof d.run = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    const t = w.world.terminals["t1"];
    if (argv[2] === "send" && t) t.status = { state: "blocked", app: "omo" };
    return answer;
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.lines).toEqual(["NOT_WOKEN lane-1 hc:t1 is open and blocked; look at its screen"]);
  expect(w.world.terminals["t1"]?.state).toBe("live");
});

test("this system names its boot, the same each time", async () => {
  const id = await systemBootId(realRun);
  expect(id).toMatch(/^[0-9A-Fa-f-]{36}$/);
  expect(await systemBootId(realRun)).toBe(id);
});

test("dori restore --dry-run reads a home, changes nothing and says so by its exit code", async () => {
  const home = w.state.dir;
  const hc = join(home, "hc");
  writeFileSync(hc, "#!/bin/sh\necho '{\"terminals\":[]}'\n");
  chmodSync(hc, 0o755);
  const config = join(home, "config.json");
  writeFileSync(
    config,
    JSON.stringify({ stateDir: home, sessionsDir: join(home, "sessions"), defaultCwd: "/repo", runtime: "hc" }),
  );
  await w.register(lane(1));
  const cli = join(import.meta.dir, "../src/cli.ts");
  const env = ["env", `PATH=${home}:/usr/bin:/bin`, `HOME=${home}`, `DORI_CONFIG=${config}`];
  const r = await realRun([...env, process.execPath, cli, "restore", "--dry-run"], { timeoutMs: 20_000 });
  expect(r).toMatchObject({ code: 0, out: `WOULD_OPEN lane-1 session=${sid(1)}\nRESTORE_OK` });
});

test("an open lane that cannot be brought back gives up an id that is another lane's now, and stays named", async () => {
  const { session: _session, ...lost } = lane(2, { pane: "t1", sessionRef: { runtime: "hc", id: "t1" } });
  await w.register(lane(1), lost);
  const d = w.deps();
  const first = await restoreLanes(d);
  expect(first.exitCode).toBe(1);
  expect(first.lines.some((line) => line.startsWith("NO_SESSION lane-2 "))).toBe(true);
  expect((await d.registry.read("lane-2"))?.sessionRef).toBeUndefined();
  const second = await restoreLanes(d);
  expect([second.exitCode, second.lines.map((line) => line.split(" ", 2).join(" "))]).toEqual([
    1,
    ["LIVE lane-1", "NO_SESSION lane-2"],
  ]);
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

test("a -- before the prompt goes with it, so the session is not read as text", async () => {
  await w.register(lane(1));
  const d = w.deps();
  await restoreLanes({ ...d, config: { ...d.config, agentCommand: ["omo", "--model", "{model}", "--", "{prompt}"] } });
  expect(w.starts()).toEqual([`omo --session ${sid(1)}`]);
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
  await objectDone(w.deps(), lane(1, { status: "done-claimed" }), ["no PR"]);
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

test("a run cut off before the registry knows the new terminal leaves one the next run closes, and nothing else", async () => {
  w.world.terminals["t80"] = hcTerm({ status: null, foreground: { name: "zsh", argv: ["zsh"], pid: 80 } });
  await w.register(lane(1));
  const d = w.deps();
  const registry: typeof d.registry = Object.create(d.registry);
  registry.write = async () => {
    throw new Error("killed here");
  };
  await restoreLanes({ ...d, registry });
  const left = Object.keys(w.world.terminals).filter((id) => id !== "t80");
  expect(left).toHaveLength(1);
  expect((await restoreLanes(d)).lines[0]).toStartWith("WOKEN lane-1 ");
  const live = Object.entries(w.world.terminals).filter(([, t]) => t.state === "live");
  expect(live.map(([, t]) => t.labels["dori.lane"])).toEqual(expect.arrayContaining([undefined, "lane-1"]));
  expect(live).toHaveLength(2);
});
