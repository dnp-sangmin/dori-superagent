import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Lane } from "../src/registry.ts";
import type { RestoreDeps } from "../src/restore.ts";
import type { Runner } from "../src/run.ts";
import { sessionDirFor } from "../src/session-id.ts";
import { depsFor, fakeClock, hcSent, newWorld, withState } from "./fakes.ts";

const T0 = Date.parse("2026-01-01T12:00:00.000Z");
const BOOT = "11111111-2222-3333-4444-555555555555";
export const sid = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;

/** Report lines in order of their text and without terminal ids: lanes open side by side, so which gets which id is chance. */
export const plain = (lines: readonly string[]): string[] =>
  lines.map((l) => l.replace(/ (?:hc:t|herdr:w1:p)\d+/, "")).toSorted();

export const lane = (n: number, over: Partial<Lane> = {}): Lane => ({
  key: `lane-${n}`,
  title: `lane ${n}`,
  thread: "none",
  brief: "/b.md",
  done: "merged acme/app#1",
  cwd: "/repo",
  session: sid(n),
  sessionRef: { runtime: "hc", id: `t${70 + n}` },
  pane: `t${70 + n}`,
  openedAt: new Date(T0 - 3_600_000).toISOString(),
  ...over,
});

/** A machine on hc whose shells run the line they are given: omo is in front from then on. */
export const restoreWorld = () => {
  const state = withState();
  const world = newWorld();
  /** `table` is what `ps -A -o pid=,ppid=,command=` shows; `dieAfterSend` stops a run between its wake text and the receipt. */
  const hands = { table: "1 0 /sbin/init", dieAfterSend: false };
  const deps = (over: Partial<RestoreDeps> = {}): RestoreDeps => {
    const base = depsFor(world, fakeClock(T0), state.dir, {
      runtime: "hc",
      laneWorkspace: "lanes",
      agentCommand: ["omo", "--model", "{model}", "{prompt}"],
      startupWaitSeconds: 4,
      leadPane: "",
    });
    const run: Runner = async (argv, opts) => {
      if (argv[0] === "ps") return { code: 0, out: hands.table, err: "" };
      if (argv[2] === "run") {
        const made = await base.run(argv, opts);
        const { address } = JSON.parse(made.out) as { address: string };
        Object.assign(world.terminals[address] ?? {}, { pid: 1_000 + Number(address.slice(1)) });
        return made;
      }
      const target = world.terminals[argv[3] ?? ""];
      const toShell = argv[2] === "send" && target?.foreground?.name === "zsh";
      const answer = await base.run(argv, opts);
      // The shell runs the line it is sent: omo is in front from then on, and works once it is spoken to.
      if (toShell && target) {
        hands.table += `\n${(target.pid ?? 0) + 500} ${target.pid} ${argv.at(-1)}`;
        Object.assign(target, {
          status: { state: "idle", app: "omo" },
          foreground: { name: "omo", argv: ["omo"], pid: 7 },
        });
      } else if (argv[2] === "send" && target?.status && !hands.dieAfterSend)
        target.status = { ...target.status, state: "working" };
      return answer;
    };
    const sleep = async () => {
      if (hands.dieAfterSend && wakes().length > 0) throw new Error("killed here");
    };
    const clock = { now: () => T0, sleep };
    return {
      ...base,
      run,
      clock,
      bootId: async () => BOOT,
      cpuPressure: () => undefined,
      launchEnv: () => ({}),
      ...over,
    };
  };

  const register = async (...lanes: Lane[]) => {
    for (const l of lanes) await deps().registry.write(l);
  };
  /** The goal omo keeps beside session `n`. */
  const goalFile = (n: number, status: string) => {
    const dir = join(sessionDirFor(join(state.dir, "sessions"), "/repo"), "extensions", "goal");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${sid(n)}.json`), JSON.stringify({ version: 1, goal: { status } }));
  };
  const wakes = () => hcSent(world).filter((text) => text.startsWith("[LEAD]"));
  const starts = () => hcSent(world).filter((text) => text.startsWith("omo "));
  const sessionFile = (n: number, text: string, timestamp = "2026-01-01T11:30:01.000Z") => {
    const dir = sessionDirFor(join(state.dir, "sessions"), "/repo");
    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ type: "message", timestamp, message: { role: "user", content: text } });
    writeFileSync(join(dir, `2026-01-01T11-30-00-000Z_${sid(n)}.jsonl`), `${line}\n`);
  };
  return { state, world, hands, deps, register, wakes, starts, sessionFile, goalFile };
};
export type RestoreWorld = ReturnType<typeof restoreWorld>;

type HerdrPane = {
  id: string;
  cmd?: string;
  status?: string;
  /** Named as an agent by herdr, with no process. */ remembered?: boolean;
  screen?: string;
};
/** herdr after its server restarted: the same pane ids, and in them what herdr itself put there. */
export const herdr = (w: RestoreWorld, panes: HerdrPane[], slow = { start: false }) => {
  let next = 1;
  const pid = (id: string) => 1_000 + Number(id.split("p")[1]);
  const base = w.deps();
  const run: Runner = async (argv) => {
    w.world.calls.push([...argv]);
    const ok = (result: unknown) => ({ code: 0, out: JSON.stringify({ result }), err: "" });
    if (argv[0] === "ps")
      return {
        code: 0,
        out: panes
          .map((p) => `${pid(p.id)} 1 -zsh\n${p.cmd ? `${pid(p.id) + 500} ${pid(p.id)} ${p.cmd}` : ""}`)
          .join("\n"),
        err: "",
      };
    const [, noun, verb, id] = argv;
    const pane = panes.find((p) => p.id === (verb === "process-info" ? argv[4] : id));
    const shown = (p: HerdrPane) => ({
      pane_id: p.id,
      workspace_id: "w1",
      ...((p.cmd && !slow.start) || p.remembered
        ? { agent: "pi", agent_status: p.status ?? "idle" }
        : { agent_status: "unknown" }),
    });
    if (noun === "tab" && verb === "create") {
      const made: HerdrPane = { id: `w1:p5${next++}` };
      panes.push(made);
      return ok({ root_pane: { pane_id: made.id, workspace_id: "w1" }, tab: { tab_id: "w1:t9" } });
    }
    if (noun === "pane" && verb === "list") return ok({ panes: panes.map(shown) });
    if (!pane) return { code: 1, out: "", err: "pane_not_found" };
    if (verb === "get") return ok({ pane: shown(pane) });
    if (verb === "read") return { code: 0, out: pane.screen ?? "", err: "" };
    if (verb === "close") panes.splice(panes.indexOf(pane), 1);
    if (verb === "run") pane.cmd = argv[4] ?? "";
    if (verb === "prompt") pane.status = "working";
    const front = pane.cmd
      ? { name: slow.start ? "env" : "omo", argv: [slow.start ? "env" : "omo"], pid: pid(pane.id) + 500 }
      : { name: "zsh", argv: ["-zsh"], pid: pid(pane.id) };
    if (verb === "process-info")
      return ok({
        process_info: {
          pane_id: pane.id,
          shell_pid: pid(pane.id),
          foreground_process_group_id: front.pid,
          foreground_processes: [front],
        },
      });
    return ok({});
  };
  return { ...base, config: { ...base.config, runtime: "herdr" as const, laneWorkspace: "w1" }, run };
};
export const inPane = (n: number, id: string) => lane(n, { pane: id, sessionRef: { runtime: "herdr", id } });
export const sessionPath = (n: number) => `/s/--repo--/2026-01-01T11-30-00-000Z_${sid(n)}.jsonl`;
export const done = (w: RestoreWorld, verb: string) =>
  w.world.calls.filter((c) => c[0] === "herdr" && c[2] === verb).map((c) => c.slice(3).join(" "));
