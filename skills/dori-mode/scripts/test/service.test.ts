import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../src/run.ts";
import { type Host, install, render, status, uninstall } from "../src/service/install.ts";
import { launchdAgent } from "../src/service/launchd.ts";
import { parseServices, withHome } from "../src/service/table.ts";
import { withState } from "./fakes.ts";

const watch = { name: "w", run: ["~/bin/watch", "a b", 'q"$HOME 100%'], when: "always", restartSec: 30 };
const weekly = {
  name: "weekly",
  run: ["/bin/sh", "~/w.sh"],
  when: { at: ["Mon 06:00", "18:05"] },
  env: { TZ: "Asia/Seoul" },
};
const every = { name: "tick", run: ["/bin/true"], when: { every: 60 }, alsoAtLogin: true };
const queue = { name: "drain", run: ["/bin/true"], when: { queue: ["~/q"] }, nice: 19, lowIo: true };
const mac = { name: "screen", run: ["/usr/bin/open"], when: "login", only: "darwin" };
const all = parseServices([watch, weekly, every, queue, mac]);

describe("the table", () => {
  test("a wrong entry stops with its name and what is wrong, never a service left out", () => {
    const bad =
      (change: object): (() => unknown) =>
      () =>
        parseServices([{ ...watch, ...change }]);
    expect(bad({ restart: 5 })).toThrow('w: unknown setting "restart"');
    expect(bad({ when: "sometimes" })).toThrow('w: "when" cannot be "sometimes"');
    expect(bad({ when: { every: 5, at: ["06:00"] } })).toThrow('"when" cannot be');
    expect(bad({ when: { at: ["6:00"] } })).toThrow('"6:00" is not a time');
    expect(bad({ run: ["watch"] })).toThrow('"run" cannot be');
    expect(bad({ name: "../x" })).toThrow('"name" cannot be');
    expect(bad({ env: { A: "x\nExecStart=/bin/evil" } })).toThrow('"env" cannot be');
    expect(() => parseServices([watch, watch])).toThrow("w: named twice");
    expect(() => parseServices([{ name: "w", when: "login" }])).toThrow('w: "run" is missing');
  });

  test("~ is the home of the machine it is rendered on, also inside a PATH, and nowhere else", () => {
    const s = withHome({ name: "x", run: ["~/a", "b~c"], when: "login", env: { PATH: "~/bin:/bin:~/x" } }, "/home/d");
    expect([s.run, s.env]).toEqual([["/home/d/a", "b~c"], { PATH: "/home/d/bin:/bin:/home/d/x" }]);
  });
});

test("launchd: each kind of when is its own key, one time a dictionary and several a list", () => {
  const agents = Object.fromEntries(all.map((s) => [s.name, launchdAgent(s)]));
  expect(agents["w"]).toMatchObject({ KeepAlive: true, RunAtLoad: true, ThrottleInterval: 30 });
  expect(agents["weekly"]).toMatchObject({
    RunAtLoad: false,
    StartCalendarInterval: [
      { Weekday: 1, Hour: 6, Minute: 0 },
      { Hour: 18, Minute: 5 },
    ],
  });
  expect(agents["tick"]).toMatchObject({ RunAtLoad: true, StartInterval: 60 });
  expect(agents["drain"]).toMatchObject({ QueueDirectories: ["~/q"], Nice: 19, LowPriorityIO: true });
  const [one] = parseServices([{ ...weekly, when: { at: ["06:00"] } }]);
  expect(launchdAgent(one!)["StartCalendarInterval"]).toEqual({ Hour: 6, Minute: 0 });
});

test("systemd: arguments stay whole, times carry their zone, and a missed one runs at the next boot", () => {
  const files = render(all, "systemd", "/home/d");
  expect(Object.keys(files).sort()).toEqual(
    ["drain.path", "drain.service", "tick.service", "tick.timer", "w.service", "weekly.service", "weekly.timer"].sort(),
  );
  expect(files["w.service"]).toContain('ExecStart="/home/d/bin/watch" "a b" "q\\"$$HOME 100%%"\n');
  expect(files["w.service"]).toContain("Restart=always\nRestartSec=30\n");
  expect(files["w.service"]).toContain("OOMPolicy=continue\n");
  expect(files["weekly.timer"]).toContain(
    "OnCalendar=Mon *-*-* 06:00:00 Asia/Seoul\nOnCalendar=*-*-* 18:05:00 Asia/Seoul\n",
  );
  expect(files["weekly.timer"]).toContain("Persistent=true\n");
  expect(files["weekly.service"]).not.toContain("[Install]");
  expect(files["tick.service"]).toContain("WantedBy=default.target\n");
  expect(files["drain.path"]).toContain("DirectoryNotEmpty=/home/d/q\n");
});

describe("install", () => {
  let state: ReturnType<typeof withState>;
  let calls: string[];
  let host: Host;
  beforeEach(() => {
    state = withState();
    calls = [];
    const run: Runner = async (argv) => {
      calls.push(argv.join(" "));
      return { code: 0, out: argv[0] === "loginctl" ? "yes" : "", err: "" };
    };
    const clock = { sleep: async () => {} };
    host = { target: "systemd", home: state.dir, dir: join(state.dir, "units"), uid: 501, user: "d", run, clock };
  });
  afterEach(() => state.done());

  test("a second install writes nothing and restarts nothing; a changed service alone is restarted", async () => {
    expect(await install(all, host)).toEqual(["SERVICES 4 changed=7 removed=0"]);
    expect(calls).toContain(
      "systemctl --user restart --no-block w.service weekly.timer tick.timer tick.service drain.path",
    );
    calls = [];
    expect(await install(all, host)).toEqual(["SERVICES 4 changed=0 removed=0"]);
    expect(calls.filter((c) => c.includes("restart"))).toEqual([]);
    calls = [];
    await install(parseServices([{ ...watch, restartSec: 5 }, weekly, every, queue]), host);
    expect(calls.filter((c) => c.includes("restart"))).toEqual(["systemctl --user restart --no-block w.service"]);
  });

  test("a service that left the table is stopped and removed; uninstall removes the rest and nothing else", async () => {
    await install(all, host);
    writeFileSync(join(host.dir, "theirs.service"), "[Service]\n");
    expect(await install(parseServices([watch]), host)).toEqual(["SERVICES 1 changed=0 removed=6"]);
    expect(calls.some((c) => c.startsWith("systemctl --user disable --now") && c.includes("weekly.timer"))).toBe(true);
    expect(readdirSync(host.dir).sort()).toEqual(["theirs.service", "w.service"]);
    expect(await uninstall(host)).toEqual(["SERVICES 0 removed=1"]);
    expect(readdirSync(host.dir)).toEqual(["theirs.service"]);
  });

  test("a file of the same name from someone else stops the install before anything is changed", async () => {
    await install(parseServices([weekly]), host);
    writeFileSync(join(host.dir, "w.service"), "[Service]\nExecStart=/bin/theirs\n");
    calls = [];
    await expect(install(all, host)).rejects.toThrow(join(host.dir, "w.service"));
    expect([calls, existsSync(join(host.dir, "drain.path"))]).toEqual([[], false]);
    expect(readFileSync(join(host.dir, "w.service"), "utf8")).toContain("/bin/theirs");
  });

  test("lingering off is said with the line that turns it on", async () => {
    const off: Host = { ...host, run: async (argv) => ({ code: 0, out: argv[0] === "loginctl" ? "no" : "", err: "" }) };
    expect((await install(all, off)).at(-1)).toContain("sudo loginctl enable-linger d");
  });

  test("a service that is down or not installed is DOWN and fails the status", async () => {
    const show =
      (active: string): Runner =>
      async (argv) => ({
        code: 0,
        out:
          argv[0] === "loginctl"
            ? "yes"
            : `LoadState=loaded\nActiveState=${active}\nSubState=x\nResult=success\nNRestarts=3`,
        err: "",
      });
    expect(await status(parseServices([watch]), { ...host, run: show("active") })).toMatchObject({ ok: true });
    const down = await status(parseServices([watch]), { ...host, run: show("activating") });
    expect([down.ok, down.lines[0]]).toEqual([false, expect.stringContaining("DOWN w activating/x")]);
    expect(down.lines[0]).toContain("restarts=3");
  });
});
