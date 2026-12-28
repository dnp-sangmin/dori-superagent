import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../src/run.ts";
import { type Host, install, uninstall } from "../src/service/install.ts";
import { status } from "../src/service/status.ts";
import { parseServices } from "../src/service/table.ts";
import { withState } from "./fakes.ts";

const watch = { name: "w", run: ["/bin/watch"], when: "always", restartSec: 30 };
const weekly = { name: "weekly", run: ["/bin/sh"], when: { at: ["Mon 06:00"] } };
const every = { name: "tick", run: ["/bin/true"], when: { every: 60 }, alsoAtLogin: true };
const once = { name: "once", run: ["/bin/true"], when: "login" };
const table = (...entries: object[]) => parseServices(entries);
const all = table(watch, weekly, every);

let state: ReturnType<typeof withState>;
let calls: string[];
/** Commands that start with one of these fail. */
let broken: string[];
let host: Host;
const base = () => ({ table: join(state.dir, "services.json"), home: state.dir, uid: 501, user: "d", pid: 40 });
const answer = (out = ""): { code: number; out: string; err: string } => ({ code: 0, out, err: "" });

beforeEach(() => {
  state = withState();
  calls = [];
  broken = [];
});
afterEach(() => state.done());

describe("systemd", () => {
  let show: (unit: string) => string;
  beforeEach(() => {
    show = () => "LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nSubState=x\nResult=success\nNRestarts=3";
    const run: Runner = async (argv) => {
      const call = argv.join(" ");
      calls.push(call);
      if (broken.some((b) => call.startsWith(b))) return { code: 1, out: "", err: "no bus" };
      return answer(argv[0] === "loginctl" ? "yes" : argv[2] === "show" ? show(String(argv[3])) : "");
    };
    const clock = { sleep: async () => {} };
    host = { ...base(), target: "systemd", dir: join(state.dir, "units"), run, clock };
  });
  const restarted = () => calls.filter((c) => c.includes("restart"));

  test("a second install writes nothing and restarts nothing; a changed service alone is restarted", async () => {
    expect(await install(all, host)).toEqual(["SERVICES 3 changed=5 removed=0"]);
    expect(restarted()).toEqual(["systemctl --user restart --no-block w.service weekly.timer tick.timer tick.service"]);
    calls = [];
    expect(await install(all, host)).toEqual(["SERVICES 3 changed=0 removed=0"]);
    expect(restarted()).toEqual([]);
    await install(table({ ...watch, restartSec: 5 }, weekly, every), host);
    expect(restarted()).toEqual(["systemctl --user restart --no-block w.service"]);
  });

  test("an install that failed part way is UNFINISHED, and the next one still restarts what it wrote", async () => {
    await install(table(watch), host);
    broken = ["systemctl --user daemon-reload"];
    const changed = table({ ...watch, restartSec: 5 }, once);
    await expect(install(changed, host)).rejects.toThrow("daemon-reload: no bus");
    broken = [];
    calls = [];
    expect((await status(changed, host)).lines).toContain(
      "UNFINISHED: the last dori service install failed part way; run it again",
    );
    await install(changed, host);
    expect(restarted()).toEqual(["systemctl --user restart --no-block w.service once.service"]);
    expect(await status(changed, host)).toMatchObject({ ok: true });
  });

  test("a service that becomes a timed job is stopped first; one that no longer runs at login leaves the login", async () => {
    await install(table(watch, every), host);
    calls = [];
    await install(
      table({ name: "w", run: ["/bin/watch"], when: { every: 5 } }, { ...every, alsoAtLogin: false }),
      host,
    );
    expect(calls[0]).toBe("systemctl --user disable --now w.service tick.service");
    expect(restarted()).toEqual(["systemctl --user restart --no-block w.timer tick.timer"]);
  });

  test("a service that left the table is stopped and removed; uninstall removes the rest and nothing else", async () => {
    await install(all, host);
    writeFileSync(join(host.dir, "theirs.service"), "[Service]\n");
    symlinkSync("/nowhere", join(host.dir, "dangling.service"));
    expect(await install(table(watch), host)).toEqual(["SERVICES 1 changed=0 removed=4"]);
    expect(calls).toContain("systemctl --user disable --now tick.service tick.timer weekly.service weekly.timer");
    expect(readdirSync(host.dir).sort()).toEqual(["dangling.service", "theirs.service", "w.service"]);
    expect(await uninstall(host)).toEqual(["SERVICES 0 removed=1"]);
    expect(readdirSync(host.dir).sort()).toEqual(["dangling.service", "theirs.service"]);
  });

  test("a file or a link of the same name from someone else stops the install before anything is changed", async () => {
    await install(table(weekly), host);
    writeFileSync(join(host.dir, "w.service"), "[Service]\nExecStart=/bin/theirs\n");
    symlinkSync("/nowhere", join(host.dir, "tick.timer"));
    calls = [];
    await expect(install(all, host)).rejects.toThrow(`${join(host.dir, "w.service")}, ${join(host.dir, "tick.timer")}`);
    expect([calls, existsSync(join(host.dir, "tick.service"))]).toEqual([[], false]);
    expect(readFileSync(join(host.dir, "w.service"), "utf8")).toContain("/bin/theirs");
  });

  test("another home's table on the same machine is left alone, by install, status and uninstall", async () => {
    await install(table(watch), host);
    const other: Host = { ...host, table: "/other/home--2/services.json" };
    await expect(install(table(watch), other)).rejects.toThrow("not written from /other/home--2/services.json");
    expect(await install(table(weekly), other)).toEqual(["SERVICES 1 changed=2 removed=0"]);
    expect((await status(table(weekly), other)).lines).toHaveLength(1);
    expect(await uninstall(other)).toEqual(["SERVICES 0 removed=2"]);
    expect(readdirSync(host.dir)).toEqual(["w.service"]);
  });

  test("run from inside a service it would restart or stop, it refuses before any change", async () => {
    await install(all, host);
    const inside: Host = { ...host, cgroup: "0::/user.slice/user@501.service/app.slice/w.service" };
    calls = [];
    const changed = table({ ...watch, restartSec: 5 }, weekly, every);
    await expect(install(changed, inside)).rejects.toThrow("this runs inside w,");
    await expect(uninstall(inside)).rejects.toThrow("this runs inside w,");
    expect(calls).toEqual([]);
    expect(await install(table(watch, weekly), inside)).toEqual(["SERVICES 2 changed=0 removed=2"]);
  });

  test("lingering off is said with the line that turns it on", async () => {
    const off: Host = { ...host, run: async (argv) => answer(argv[0] === "loginctl" ? "no" : "") };
    expect((await install(all, off)).at(-1)).toContain("sudo loginctl enable-linger d");
  });

  test("a service that is down, or was never installed, is DOWN and fails the status", async () => {
    expect(await status(table(watch), host)).toMatchObject({ ok: true });
    show = () =>
      "LoadState=loaded\nUnitFileState=enabled\nActiveState=activating\nSubState=x\nResult=success\nNRestarts=3";
    const down = await status(table(watch), host);
    expect([down.ok, down.lines[0]]).toEqual([false, expect.stringMatching(/^DOWN w activating\/x .*restarts=3/)]);
    // systemd answers for a unit it does not know as for one that ended well.
    show = () => "LoadState=not-found\nActiveState=inactive\nSubState=dead\nResult=success\nNRestarts=0";
    expect(await status(table(once), host)).toEqual({ ok: false, lines: ["DOWN once not installed"] });
    show = () =>
      "LoadState=loaded\nUnitFileState=enabled\nActiveState=inactive\nSubState=dead\nResult=success\nNRestarts=0";
    expect(await status(table(once), host)).toMatchObject({ ok: true });
    broken = ["systemctl --user show"];
    await expect(status(table(once), host)).rejects.toThrow("show once.service: no bus");
  });
});

describe("launchd", () => {
  /** Loaded agents, and for how many more looks one that was told to go is still there. */
  let agents: Map<string, number>;
  let lingers: number;
  let printed: string;
  let processes: string;
  beforeEach(() => {
    agents = new Map();
    lingers = 0;
    processes = "40 1\n";
    printed = "\tstate = running\n\truns = 2\n\tlast exit code = (never exited)\n";
    const run: Runner = async (argv) => {
      if (argv[0] === "ps") return answer(processes);
      const [, verb, target = "", file = ""] = argv;
      if (verb !== "print") calls.push(argv.slice(1).join(" ").replaceAll(state.dir, "~"));
      if (broken.some((b) => argv.join(" ").includes(b))) return { code: 5, out: "", err: "Input/output error" };
      const label = target.split("/")[2] ?? "";
      const left = agents.get(label);
      if (verb === "bootstrap") {
        const name = file.slice(file.lastIndexOf("/") + 1, -".plist".length);
        if (agents.has(name)) return { code: 5, out: "", err: "already loaded" };
        agents.set(name, Number.POSITIVE_INFINITY);
      } else if (left === undefined) return { code: 113, out: "", err: "Could not find service" };
      else if (verb === "bootout") agents.set(label, lingers);
      else if (left === 0) {
        agents.delete(label);
        return { code: 113, out: "", err: "Could not find service" };
      } else agents.set(label, left - 1);
      return answer(printed);
    };
    const clock = { sleep: async () => {} };
    host = { ...base(), target: "launchd", dir: join(state.dir, "agents"), run, clock };
  });

  test("a second install loads nothing; a changed agent is replaced only once the old one has ended", async () => {
    expect(await install(all, host)).toEqual(["SERVICES 3 changed=3 removed=0"]);
    expect(calls).toEqual(["w", "weekly", "tick"].map((n) => `bootstrap gui/501 ~/agents/${n}.plist`));
    calls = [];
    expect(await install(all, host)).toEqual(["SERVICES 3 changed=0 removed=0"]);
    expect(calls).toEqual([]);
    lingers = 5;
    await install(table({ ...watch, restartSec: 5 }, weekly, every), host);
    expect(calls).toEqual(["bootout gui/501/w", "bootstrap gui/501 ~/agents/w.plist"]);
    lingers = 1_000;
    await expect(install(all, host)).rejects.toThrow("w.plist is still ending");
  });

  test("an agent launchd refused is loaded by the next install, and so are the ones after it", async () => {
    broken = ["weekly.plist"];
    await expect(install(all, host)).rejects.toThrow("Input/output error");
    broken = [];
    calls = [];
    await install(all, host);
    expect([...agents.keys()].sort()).toEqual(["tick", "w", "weekly"]);
    expect(await status(all, host)).toMatchObject({ ok: true });
  });

  test("an agent that left the table is unloaded and removed, and uninstall leaves nothing", async () => {
    await install(all, host);
    expect(await install(table(watch), host)).toEqual(["SERVICES 1 changed=0 removed=2"]);
    expect([[...agents.keys()], readdirSync(host.dir)]).toEqual([["w"], ["w.plist"]]);
    await uninstall(host);
    expect([[...agents.keys()], readdirSync(host.dir)]).toEqual([[], []]);
  });

  test("run from below an agent it would replace, it refuses and leaves the agent loaded", async () => {
    await install(all, host);
    calls = [];
    processes = "   40    30\n   30    20\n   20     1\n   99     1";
    printed = "\tstate = running\n\tpid = 20\n";
    const changed = table({ ...watch, restartSec: 5 }, weekly, every);
    await expect(install(changed, host)).rejects.toThrow("this runs inside w,");
    expect([calls, [...agents.keys()].sort()]).toEqual([[], ["tick", "w", "weekly"]]);
    printed = "\tstate = running\n\tpid = 99\n";
    expect(await install(changed, host)).toEqual(["SERVICES 3 changed=1 removed=0"]);
  });

  test("status reads the agent's state and last exit", async () => {
    expect((await status(table(watch), host)).lines).toEqual(["DOWN w not installed"]);
    await install(table(watch, weekly), host);
    printed = "\tstate = not running\n\truns = 4\n\tlast exit code = 0\n";
    expect((await status(table(watch, weekly), host)).lines).toEqual([
      "DOWN w not running exit=0 runs=4",
      "UP weekly not running exit=0 runs=4",
    ]);
    printed = "\tstate = not running\n\truns = 4\n\tlast exit code = 78\n";
    expect((await status(table(weekly), host)).ok).toBe(false);
    broken = ["print"];
    await expect(status(table(weekly), host)).rejects.toThrow("launchctl print weekly: Input/output error");
  });
});
