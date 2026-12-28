import { afterEach, beforeEach, expect, test } from "bun:test";

import { restoreLanes } from "../src/restore.ts";
import type { Runner } from "../src/run.ts";
import { hcSent } from "./fakes.ts";
import { hcTerm } from "./hc-runner.ts";
import {
  done,
  herdr,
  inPane,
  lane,
  plain,
  restoreWorld,
  type RestoreWorld,
  sessionPath,
  sid,
} from "./restore-world.ts";

// One lane's trouble is one line of the report: the others come back, and nothing piles up from run to run.
let w: RestoreWorld;
beforeEach(() => {
  w = restoreWorld();
});
afterEach(() => w.state.done());

test("a terminal that does not answer is named, and the other lanes come back", async () => {
  w.world.terminals["t71"] = hcTerm();
  await w.register(lane(1), lane(2));
  const d = w.deps();
  const run: Runner = async (argv, opts) =>
    argv[2] === "get" && argv[3] === "t71" ? { code: 5, out: "", err: "unavailable" } : d.run(argv, opts);

  const r = await restoreLanes({ ...d, run });

  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("UNREADABLE lane-1 ");
  expect(plain(r.lines)).toContain("WOKEN lane-2");
  expect(w.starts().join()).not.toContain(sid(1));
});

test("a bare omo whose state herdr has not made out is not closed", async () => {
  await w.register(inPane(1, "w1:p1"));
  const r = await restoreLanes(
    herdr(w, [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}`, status: "unknown" }]),
  );
  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("BARE lane-1 herdr:w1:p1 ");
  expect(done(w, "close")).toEqual([]);
});

test("an agent that never starts leaves no terminal behind, however often restore runs", async () => {
  await w.register(lane(1));
  const d = w.deps();
  // The shell is given the line and stays in front: omo ended at once.
  const run: Runner = async (argv, opts) => (argv[2] === "send" ? { code: 0, out: "{}", err: "" } : d.run(argv, opts));
  for (let i = 0; i < 3; i++) {
    const r = await restoreLanes({ ...d, run });
    expect(r.exitCode).toBe(1);
    expect(r.lines[0]).toStartWith("NOT_UP lane-1 ");
    expect(Object.keys(w.world.terminals)).toEqual([]);
  }
  expect((await restoreLanes(d)).lines).toEqual(["WOKEN lane-1 hc:t1"]);
});

test("a lead that was down hears on the next run what came back", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const withLead = { ...d, config: { ...d.config, leadPane: "t60" } };
  const told = () => hcSent(w.world).filter((text) => text.startsWith("[DORI]"));

  expect((await restoreLanes(withLead)).lines.at(-1)).toStartWith("LEAD_NOT_TOLD hc:t60 ");
  expect(told()).toEqual([]);
  w.world.terminals["t60"] = hcTerm();
  await restoreLanes(withLead);
  await restoreLanes(withLead);

  expect(told()).toHaveLength(1);
  expect(told()[0]).toContain("1 lanes are back");
});

test("a lane whose old hc id went to one of the roles is reopened", async () => {
  w.world.terminals["t71"] = hcTerm({ labels: { "dori.role": "duty", "dori.name": "duty" } });
  w.hands.table = "901 900 omo --model m --append-system-prompt duty";
  await w.register(lane(1));
  expect((await restoreLanes(w.deps())).lines).toEqual(["WOKEN lane-1 hc:t2"]);
});

test("a bare omo herdr shows as working for a moment after its start is opened again once it is idle", async () => {
  await w.register(inPane(1, "w1:p1"));
  const pane = { id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}`, status: "working" };
  const d = herdr(w, [pane]);
  let looks = 0;
  const sleep = async () => {
    if (++looks === 3) pane.status = "idle";
  };
  expect((await restoreLanes({ ...d, clock: { ...d.clock, sleep } })).lines).toEqual(["WOKEN lane-1 herdr:w1:p51"]);
});

test("a session that runs in a pane restore may not close is not opened a second time", async () => {
  await w.register(inPane(1, "w1:p1"));
  const d = herdr(w, [{ id: "w1:p1", cmd: `/x/omo --session ${sessionPath(1)}` }]);
  const r = await restoreLanes({ ...d, config: { ...d.config, leadPane: "w1:p1" } });
  expect(r.exitCode).toBe(1);
  expect(r.lines[0]).toStartWith("FAILED lane-1 its session runs in herdr:w1:p1");
  expect(done(w, "run")).toEqual([]);
});

test("a lane on a runtime that does not answer waits for it; one on a runtime this machine no longer has moves", async () => {
  await w.register(inPane(1, "w1:p1"));
  const d = w.deps(); // new lanes open on hc
  const herdrSays =
    (code: number): Runner =>
    async (argv, opts) =>
      argv[0] === "herdr" ? { code, out: "", err: "server_unavailable" } : d.run(argv, opts);

  const down = await restoreLanes({ ...d, run: herdrSays(1) });
  expect(down.exitCode).toBe(1);
  expect(down.lines[0]).toStartWith("UNREADABLE lane-1 herdr:w1:p1");
  expect(w.starts()).toEqual([]);

  expect((await restoreLanes({ ...d, run: herdrSays(127) })).lines).toEqual(["WOKEN lane-1 hc:t1"]);
});

test("a session someone opens by hand while its terminal is being made is not opened a second time", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    if (argv[2] === "run") w.hands.table += `\n77 1 omo --session ${sid(1)}`;
    return answer;
  };
  const r = await restoreLanes({ ...d, run });
  expect(r.lines).toEqual(["FAILED lane-1 ELSEWHERE by now, as pid 77; left alone"]);
  expect(w.starts()).toEqual([]);
  expect(w.world.terminals["t1"]).toBeUndefined();
});

test("a bare omo is known by a session file whose folder has a space in its name", async () => {
  await w.register(inPane(1, "w1:p1"));
  const cmd = `/x/omo --session ${sessionPath(1).replace("--repo--", "--my repo--")}`;
  const r = await restoreLanes(herdr(w, [{ id: "w1:p1", cmd }]));
  expect(r.lines).toEqual(["WOKEN lane-1 herdr:w1:p51"]);
  expect(done(w, "close")).toEqual(["w1:p1"]);
});

test("an hc terminal a cut-off run left at its shell is closed when the lane is opened again", async () => {
  w.world.terminals["t71"] = hcTerm({
    status: null,
    foreground: { name: "zsh", argv: ["zsh"], pid: 900 },
    labels: { "dori.role": "lane", "dori.lane": "lane-1" },
  });
  await w.register(lane(1));
  const r = await restoreLanes(w.deps());
  expect(r.exitCode).toBe(0);
  expect(plain(r.lines)).toEqual(["WOKEN lane-1"]);
  expect(Object.keys(w.world.terminals)).toHaveLength(1);
});

test("a session written down as the path of its file is the same session", async () => {
  await w.register(lane(1, { session: sessionPath(1), sessionVia: "argv" }));
  expect((await restoreLanes(w.deps())).lines).toEqual(["WOKEN lane-1 hc:t1"]);
  expect(w.starts()[0]).toEndWith(`--session ${sid(1)}`);
});

test("a program that only reads the session's file does not hold the session", async () => {
  await w.register(lane(1));
  w.hands.table = `1 0 /sbin/init\n77 1 tail -F ${sessionPath(1)}\n78 1 /x/omo -p --system-prompt /m/${sid(1)}/prompt.md`;
  expect((await restoreLanes(w.deps())).lines).toEqual(["WOKEN lane-1 hc:t1"]);
});

test("a wake text no session shows is named, and never sent a second time while the agent works", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const run: Runner = async (argv, opts) => {
    const answer = await d.run(argv, opts);
    const target = w.world.terminals[argv[3] ?? ""];
    if (argv[2] === "send" && target) target.status = { state: "working", app: "omo" };
    return answer;
  };
  const first = await restoreLanes({ ...d, run });
  const second = await restoreLanes({ ...d, run });
  expect(first.lines).toEqual(["NOT_CONFIRMED lane-1 hc:t1 was sent the text, but its session does not show it yet"]);
  expect(second.lines).toEqual(["NOT_CONFIRMED lane-1 hc:t1 was sent the text and is working; not sent again"]);
  expect([first.exitCode, second.exitCode, w.wakes().length]).toEqual([1, 1, 1]);
});

test("an agent in its own terminal that the runtime does not show is named and left alone", async () => {
  w.world.terminals["t71"] = hcTerm({ status: null, foreground: { name: "zsh", argv: ["zsh"], pid: 900 } });
  w.hands.table = `900 1 zsh\n901 900 omo --session ${sid(1)}`;
  await w.register(lane(1));
  const r = await restoreLanes(w.deps());
  expect(r).toEqual({
    exitCode: 1,
    lines: ["NOT_SHOWN lane-1 runs as pid 901 in hc:t71, which shows no agent; left alone"],
  });
  expect(w.starts()).toEqual([]);
});

test("a runtime that never answers, or a system that does not name its boot, ends the run with one line", async () => {
  await w.register(lane(1));
  const d = w.deps();
  const down: Runner = async (argv, opts) =>
    argv[2] === "ls" ? { code: 1, out: "", err: "no server" } : d.run(argv, opts);
  const silent = await restoreLanes({ ...d, run: down });
  expect([silent.exitCode, silent.lines.length]).toEqual([1, 1]);
  expect(silent.lines[0]).toStartWith("RESTORE hc does not answer: ");
  const bootId = async () => {
    throw new Error("this system does not name its boot");
  };
  expect(await restoreLanes({ ...d, bootId })).toEqual({
    exitCode: 1,
    lines: ["RESTORE this system does not name its boot"],
  });
  expect(w.starts()).toEqual([]);
});

test("a healthy lane whose session is known by its start time only is live, and every call has an end", async () => {
  w.world.terminals["t71"] = hcTerm({ pid: 900 });
  w.hands.table = "900 1 zsh\n901 900 omo --model m";
  w.sessionFile(1, "hello");
  await w.register(lane(1, { sessionVia: "start-time" }));
  const d = w.deps();
  const limits = new Set<number | undefined>();
  const run: Runner = async (argv, opts) => {
    limits.add(opts?.timeoutMs);
    if (argv.includes("lstart=")) return { code: 0, out: "2026-01-01T11:30:00Z", err: "" };
    return d.run(argv, opts);
  };
  expect(await restoreLanes({ ...d, run })).toEqual({ exitCode: 0, lines: ["LIVE lane-1 hc:t71"] });
  expect([...limits]).toEqual([60_000]);
});
