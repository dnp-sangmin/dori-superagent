import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LeadWake } from "../src/lead-wake.ts";
import { withState } from "./fakes.ts";

const dm = (ts: string, text = "hi") => `INBOUND unread D1 - ${ts} U1 "${text}"`;
const reply = (ts: string) => `INBOUND thread C1 1.0 ${ts} U1 "reply"`;

describe("dori lead-wake", () => {
  let state: ReturnType<typeof withState>;
  const write = (name: string, ...lines: string[]) =>
    appendFileSync(join(state.dir, `${name}.log`), lines.map((l) => `${l}\n`).join(""));
  beforeEach(() => {
    state = withState();
  });
  afterEach(() => state.done());

  test("gives every watcher's new lines once, what a person waits on first, and a half-written line when it is whole", () => {
    write("a-watch", "LANE_DONE x");
    write("inbound", reply("2.1"), dm("2.2"));
    const wake = new LeadWake(state.dir);
    expect(wake.look()).toEqual([dm("2.2"), "LANE_DONE x", reply("2.1")]);
    expect(wake.look()).toEqual([]);
    appendFileSync(join(state.dir, "a-watch.log"), "LANE_ST");
    expect(wake.look()).toEqual([]);
    appendFileSync(join(state.dir, "a-watch.log"), "UCK y\n");
    expect(wake.look()).toEqual(["LANE_STUCK y"]);
  });

  test("the next lead starts with what the last one was given just before it died, and with what came since", () => {
    write("inbound", dm("1.1"));
    const first = new LeadWake(state.dir);
    first.look();
    first.look();
    write("inbound", dm("1.2"));
    expect(first.look()).toEqual([dm("1.2")]);
    write("inbound", dm("1.3"));
    const second = new LeadWake(state.dir);
    expect(second.look()).toEqual([dm("1.2"), dm("1.3")]);
    // The one a dead lead left behind stops, and does not move the place.
    expect(first.look()).toBeUndefined();
    second.look();
    expect(new LeadWake(state.dir).look()).toEqual([]);
  });

  test("a message the inbound wrote twice around a kill comes once, also to the next lead", () => {
    write("inbound", dm("3.1"), dm("3.1"), dm("3.2"));
    const wake = new LeadWake(state.dir);
    expect(wake.look()).toEqual([dm("3.1"), dm("3.2")]);
    wake.look();
    write("inbound", dm("3.2"), "LANE_DONE x", "LANE_DONE x");
    expect(new LeadWake(state.dir).look()).toEqual(["LANE_DONE x", "LANE_DONE x"]);
  });

  test("a DM that stayed unread through a long absence is said once, and again at a later poll", () => {
    const unread = 'INBOUND unread D1 - - - "0 mention(s), unread"';
    write("inbound", ...Array.from({ length: 200 }, () => unread), "LANE_DONE x");
    const wake = new LeadWake(state.dir);
    expect(wake.look()).toEqual([unread, "LANE_DONE x"]);
    write("inbound", unread);
    expect(wake.look()).toEqual([unread]);
  });

  test("a long backlog comes in pieces with nothing missing, and a file that was cut is read from its start", () => {
    const all = Array.from({ length: 500 }, (_, i) => dm(`4.${1000 + i}`, "가".repeat(60)));
    write("inbound", ...all);
    const wake = new LeadWake(state.dir);
    const looks: string[][] = [];
    for (let look = wake.look(); look && look.length > 0; look = wake.look()) looks.push(look);
    expect(looks.length).toBeGreaterThan(3);
    expect(looks.flat()).toEqual(all);
    writeFileSync(join(state.dir, "inbound.log"), `${dm("5.1")}\n`);
    expect(wake.look()).toEqual([dm("5.1")]);
  });

  test("one line longer than a piece does not block the file", () => {
    write("a", "x".repeat(40_000), "after");
    const wake = new LeadWake(state.dir);
    expect([wake.look(), wake.look(), wake.look()].flat().join("")).toBe(`${"x".repeat(40_000)}after`);
  });
});
