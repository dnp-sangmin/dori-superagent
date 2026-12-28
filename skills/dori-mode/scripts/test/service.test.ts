import { describe, expect, test } from "bun:test";
import { render } from "../src/service/install.ts";
import { launchdAgent } from "../src/service/launchd.ts";
import { parseServices, withHome } from "../src/service/table.ts";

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
    expect(bad({ out: "watch.log" })).toThrow('"out" cannot be');
    expect(bad({ when: { queue: ["q"] } })).toThrow('"when" cannot be');
    expect(bad({ processType: "Fast" })).toThrow('"processType" cannot be');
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

test("launchd knows only the machine's zone: a time meant for another one stops with the entry's name", () => {
  expect(() => render(all, "launchd", "/home/d", "Europe/Berlin")).toThrow("weekly: launchd runs");
  expect(Object.keys(render(all, "launchd", "/home/d", "Asia/Seoul"))).toContain("weekly.plist");
});
