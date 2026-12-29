import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LeadWake } from "../src/lead-wake.ts";
import { appendLines, lineWriter } from "../src/one-line.ts";

test("a line that broke off in the middle does not swallow the start of the next one", () => {
  let file = "";
  let room = 9;
  const print = lineWriter((bytes, at) => {
    if (room === 0) throw new Error("ENOSPC");
    const took = Math.min(room, bytes.length - at);
    file += bytes.toString("utf8", at, at + took);
    room -= took;
    return took;
  });
  expect(() => print("LANE_CLOSED one")).toThrow("ENOSPC");
  expect(() => print("LANE_CLOSED one")).toThrow("ENOSPC");
  room = 100;
  print("LANE_CLOSED one");
  print("LANE_CLOSED two");
  expect(file).toBe("LANE_CLOS\nLANE_CLOSED one\nLANE_CLOSED two\n");
});

test("a reply that broke off on a full disk hides neither itself nor the next one", () => {
  const dir = mkdtempSync(join(tmpdir(), "dori-torn-"));
  try {
    const reply = (ts: string, text: string) => `INBOUND own-thread C1 1.0 ${ts} U1 "${text}"`;
    const file = join(dir, "slack-rest.log");
    writeFileSync(file, reply("2.1", "first words").slice(0, -4));
    appendLines(file, `${reply("2.2", "next")}\n`);
    appendLines(file, `${reply("2.1", "first words")}\n${reply("2.2", "next")}\n`);
    expect(readFileSync(file, "utf8").split("\n")).toHaveLength(5);
    const lines = new LeadWake(dir).look() ?? [];
    expect(lines).toContain(reply("2.1", "first words"));
    expect(lines.filter((line) => line === reply("2.2", "next"))).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a warning that comes at every poll is said once an hour", () => {
  const dir = mkdtempSync(join(tmpdir(), "dori-warn-"));
  try {
    const wake = new LeadWake(dir);
    const poll = (minute: number) => {
      appendLines(join(dir, "inbound.log"), "WARN fetch failed\nWARN slack: 503\n");
      return wake.look(minute * 60_000)?.length;
    };
    expect([0, 1, 2, 59, 60, 61].map(poll)).toEqual([2, 0, 0, 0, 2, 0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
