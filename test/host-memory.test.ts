import { expect, test } from "bun:test";

import { cgroupMemoryFiles, usableMemory } from "../src/host.ts";

const GB = 1024 ** 3;
const MEMINFO = "MemTotal:       129499136 kB\nMemFree:        90000000 kB\nMemAvailable:   107374182 kB\n";
const group = (dir: string, max: string, current = 0, stat = ""): [string, string][] => [
  [`${dir}/memory.max`, `${max}\n`],
  [`${dir}/memory.current`, `${current}\n`],
  [`${dir}/memory.stat`, stat],
];

test("the limits of a process are those of its own cgroup and of every group above it", () => {
  const files = cgroupMemoryFiles("0::/user.slice/app.slice\n").filter((f) => f.endsWith(".max"));
  expect(files).toEqual([
    "/sys/fs/cgroup/user.slice/app.slice/memory.max",
    "/sys/fs/cgroup/user.slice/memory.max",
    "/sys/fs/cgroup/memory.max",
  ]);
  // A container with its own cgroup namespace sees itself as the root; cgroup v1 has no such line.
  expect(cgroupMemoryFiles("0::/\n")[0]).toBe("/sys/fs/cgroup/memory.max");
  expect(cgroupMemoryFiles("4:memory:/docker/abc\n")).toEqual([]);
});

test("a cgroup limit that leaves less than the machine has is what a process may use", () => {
  const stat = `anon ${5 * GB}\ninactive_file ${GB}\nactive_file ${GB}\nslab_reclaimable 0\n`;
  const limited = usableMemory(MEMINFO, new Map(group("/sys/fs/cgroup", String(8 * GB), 7 * GB, stat)));
  expect(limited).toEqual({ totalGb: 8, freeGb: 3 });
});

test("the tightest level wins, wherever it is", () => {
  const levels = [...group("/sys/fs/cgroup/a/b", "max", GB), ...group("/sys/fs/cgroup/a", String(4 * GB), 5 * GB)];
  expect(usableMemory(MEMINFO, new Map(levels))).toEqual({ totalGb: 4, freeGb: 0 });
});

test("without a limit, with one above what the machine has left, or with unreadable files, the machine decides", () => {
  const machine = { totalGb: 123.5, freeGb: 107374182 / 1024 ** 2 };
  const none: [string, string][][] = [
    [],
    group("/sys/fs/cgroup", "max", GB),
    group("/sys/fs/cgroup", String(200 * GB), GB),
    [["/sys/fs/cgroup/memory.max", ""]],
  ];
  for (const files of none) expect(usableMemory(MEMINFO, new Map(files))).toEqual(machine);
  expect(usableMemory("", new Map())).toBeUndefined();
});
