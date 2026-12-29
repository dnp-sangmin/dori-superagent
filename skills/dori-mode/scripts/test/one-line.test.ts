import { expect, test } from "bun:test";
import { lineWriter } from "../src/one-line.ts";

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
