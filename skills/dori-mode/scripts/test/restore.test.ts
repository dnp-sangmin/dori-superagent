import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { closeLane } from "../src/done-flow.ts";
import { restoreLanes } from "../src/restore.ts";
import { run as realRun, type Runner } from "../src/run.ts";
import { PS_ARGV, sessionDirFor } from "../src/session-id.ts";
import { hcSent } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";
import { lane, plain, restoreWorld, type RestoreWorld, sid } from "./restore-world.ts";

// After a reboot the terminals are gone while the registry still names the lanes in them, here on hc, which counts its
// terminals from t1 again. The login unit, a periodic check and a person may all run dori restore.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

const own = (n: number) => ({ "dori.role": "lane", "dori.lane": `lane-${n}` });

test("every lane comes back with its own command in its own session, however often restore runs, and is sent no text", async () => {
  await w.register(...[1, 2, 3, 4].map((n) => lane(n)));
  const first = await restoreLanes(w.deps());
  const second = await restoreLanes(w.deps());

  expect(first.exitCode).toBe(0);
  expect(plain(first.lines)).toEqual([
    "OPENED lane-1",
    "OPENED lane-2",
    "OPENED lane-3",
    "OPENED lane-4",
    "SAY_GO_ON lane-1 lane-2 lane-3 lane-4 (no text was sent; one that does not go on by itself needs a word)",
  ]);
  expect(hcSent(w.world).toSorted()).toEqual([1, 2, 3, 4].map((n) => `omo --model m1 --session ${sid(n)}`));
  expect([second.exitCode, ...plain(second.lines)]).toEqual([
    0,
    "LIVE lane-1",
    "LIVE lane-2",
    "LIVE lane-3",
    "LIVE lane-4",
  ]);
  const stored = await w.deps().registry.read("lane-1");
  expect(stored).toMatchObject({ session: sid(1), sessionRef: { runtime: "hc" }, pane: stored?.sessionRef?.id });
  expect(stored?.history?.at(-1)?.note).toBe(`reopened in hc:${stored?.pane}`);
});

test("a lane that is alive, paused, finished or closed is not opened; a paused one is when asked", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: own(1) });
  w.hands.table = `901 900 omo --session ${sid(1)}`;
  const status = (n: number, s: "paused" | "done-claimed" | "closed") => lane(n, { status: s });
  await w.register(lane(1), status(2, "paused"), status(3, "done-claimed"), status(4, "closed"));
  expect(await restoreLanes(w.deps())).toEqual({
    exitCode: 0,
    lines: [
      "LIVE lane-1 hc:t71",
      "SKIPPED lane-2 is paused; dori restore --paused opens it",
      "SKIPPED lane-3 is done-claimed",
    ],
  });
  expect(w.starts()).toEqual([]);
  expect((await restoreLanes(w.deps(), { paused: true })).lines).toContain("OPENED lane-2 hc:t2");
});

test("an old id that is another lane's, the lead's or a person's terminal by now is left alone, and the lane comes back", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: own(9) });
  w.world.terminals["t72"] = hcTerm({ labels: { "dori.role": "lead" } });
  w.world.terminals["t73"] = hcTerm();
  await w.register(lane(1), lane(2), lane(3));
  const r = await restoreLanes(w.deps());
  expect(plain(r.lines).slice(0, 3)).toEqual(["OPENED lane-1", "OPENED lane-2", "OPENED lane-3"]);
  expect(["t71", "t72", "t73"].map((id) => w.world.terminals[id]?.state)).toEqual(["live", "live", "live"]);
});

test("closing a done lane does not end the lane that was opened again under its old id", async () => {
  const done = lane(2, { status: "done-claimed", pane: "t1", sessionRef: { runtime: "hc", id: "t1" } });
  await w.register(lane(1), done);
  const d = w.deps();
  await restoreLanes(d);
  expect((await d.registry.read("lane-1"))?.pane).toBe("t1");
  expect((await closeLane(d, done, "done")).lines.join()).toContain("pane t1 was opened for lane-1: not closed");
  expect(w.world.terminals["t1"]?.state).toBe("live");
});

test("what is in doubt is named, the exit code says so, and the other lanes come back", async () => {
  const { session: _none, ...lost } = lane(1);
  const { model: _model, ...adopted } = lane(2);
  w.hands.table = `77 1 omo --session ${sid(3)}\n78 1 omo-host You are the lane-9 lane; report as`;
  const other = sessionDirFor(join(w.state.dir, "sessions"), "/elsewhere");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, `2026-01-01T11-30-00-000Z_${sid(4)}.jsonl`), "{}\n");
  const { sessionRef: _ref, pane: _pane, ...nowhere } = lane(5);
  await w.register(lost, adopted, lane(3), lane(4), nowhere, lane(7));
  const r = await restoreLanes(w.deps());
  expect(r.exitCode).toBe(1);
  expect(r.lines.slice(0, 6)).toEqual([
    "LEFT lane-1: no session is surely its own",
    "LEFT lane-2: it was adopted, so the command to open it with is not known",
    "LEFT lane-3: its session is open as pid 77, not in hc:t73",
    "LEFT lane-4: its session belongs to another folder than /repo; correct its cwd in the registry",
    "LEFT lane-5: it has no terminal on record",
    "OPENED lane-7 hc:t1",
  ]);
  expect(w.starts()).toHaveLength(1);
});

test("a terminal that does not answer is a doubt, not a lane that is gone", async () => {
  await w.register(lane(1), lane(2));
  const d = w.deps();
  const run: Runner = async (argv, opts) =>
    argv[2] === "get" && argv[3] === "t71" ? { code: 5, out: "", err: "unavailable" } : d.run(argv, opts);
  const r = await restoreLanes({ ...d, run });
  expect(r.exitCode).toBe(1);
  expect(r.lines.slice(0, 2)).toEqual(["LEFT lane-1: hc cannot say whose t71 is: unavailable", "OPENED lane-2 hc:t1"]);
});

test("lanes that share a session guessed by start time each get the one that names them", async () => {
  await w.register(...[1, 2].map((n) => lane(n, { session: sid(1), sessionVia: "start-time" })));
  for (const n of [1, 2]) w.sessionFile(n, `You are the lane-${n} lane; report as the brief says.`);
  await restoreLanes(w.deps());
  expect(
    w
      .starts()
      .map((line) => line.split(" ").at(-1))
      .toSorted(),
  ).toEqual([sid(1), sid(2)]);
});

test("a session someone opens by hand while its terminal is being made is not opened a second time", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    if (argv[2] === "run") w.hands.table += `\n77 1 omo --session ${sid(1)}`;
    return answer;
  };
  expect(await restoreLanes({ ...d, run })).toEqual({
    exitCode: 1,
    lines: ["LEFT lane-1: its session is open as pid 77"],
  });
  expect(w.starts()).toEqual([]);
  expect(w.world.terminals["t1"]).toBeUndefined();
  expect((await d.registry.read("lane-1"))?.pane).toBe("t71");
});

test("a lane closed or paused while its terminal is being made is not started", async () => {
  await w.register(lane(1), lane(2));
  const d = w.deps();
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    if (argv[2] === "run") await w.register(lane(1, { status: "closed" }), lane(2, { status: "paused" }));
    return answer;
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.lines.toSorted()).toEqual(["LEFT lane-1: was closed meanwhile", "LEFT lane-2: is paused by now"]);
  expect(w.starts()).toEqual([]);
  expect((await d.registry.read("lane-1"))?.status).toBe("closed");
});

test("an agent that never shows leaves no terminal behind, however often restore runs", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "send") return { code: 0, out: JSON.stringify({ status: null, turn: 1, started: true }), err: "" };
    return d.run(argv, opts);
  };
  for (let i = 0; i < 2; i++) {
    const r = await restoreLanes({ ...d, run });
    expect(r.exitCode).toBe(1);
    expect(r.lines[0]).toMatch(/^LEFT lane-1: its agent did not show in 20 s; hc:t\d is closed, back at the shell$/);
  }
  expect(Object.values(w.world.terminals).filter((t) => t.state === "live")).toEqual([]);
});

test("the shell a cut-off run left is closed when the lane is opened again", async () => {
  w.world.terminals["t71"] = hcTerm({
    labels: own(1),
    status: null,
    foreground: { name: "zsh", argv: ["zsh"], pid: 900 },
  });
  await w.register(lane(1));
  expect((await restoreLanes(w.deps())).lines[0]).toBe("OPENED lane-1 hc:t2");
  expect(w.world.terminals["t71"]?.state).not.toBe("live");
});

test("a second restore is refused while one is at work, and one that was cut off holds nothing", async () => {
  await w.register(lane(1));
  const d = w.deps();
  let second: Awaited<ReturnType<typeof restoreLanes>> | undefined;
  const run: Runner = async (argv, opts) => {
    if (argv[2] === "run") second = await restoreLanes(w.deps());
    return d.run(argv, opts);
  };
  expect((await restoreLanes({ ...d, run })).exitCode).toBe(0);
  expect(second).toEqual({ exitCode: 1, lines: ["RUNNING another dori restore is at work in this home"] });
  expect(w.starts()).toHaveLength(1);
});

test("a runtime that never answers ends the run with one line, and every call has an end", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const limits = new Set<number | undefined>();
  const run: Runner = async (argv, opts) => {
    limits.add(opts?.timeoutMs);
    return argv[2] === "ls" ? { code: 1, out: "", err: "no server" } : d.run(argv, opts);
  };
  const r = await restoreLanes({ ...d, run });
  expect([r.exitCode, r.lines.length]).toEqual([1, 1]);
  expect(r.lines[0]).toStartWith("RESTORE hc does not answer: ");
  expect([...limits]).toEqual([60_000]);
});

test("a -- before the prompt goes with it, so the session is not read as text", async () => {
  await w.register(lane(1));
  const d = w.deps();
  await restoreLanes({ ...d, config: { ...d.config, agentCommand: ["omo", "--model", "{model}", "--", "{prompt}"] } });
  expect(w.starts()).toEqual([`omo --model m1 --session ${sid(1)}`]);
});

test("only this user's processes count: another user's lane can have the same key", () => {
  expect([...PS_ARGV].slice(0, 3)).toEqual(["ps", "-U", String(process.getuid?.())]);
});

test("dori restore --dry-run reads a home, changes nothing and says so by its exit code", async () => {
  const home = w.state.dir;
  const hc = join(home, "hc");
  writeFileSync(hc, '#!/bin/sh\n[ "$2" = get ] && exit 3\necho \'{"terminals":[]}\'\n');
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
