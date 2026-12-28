import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { AnswerRight } from "../src/answer-right.ts";
import { handedPosts, handoverText, postId, readHandover, saveShown, shownPosts } from "../src/handover.ts";
import { withState } from "./fakes.ts";

let state: ReturnType<typeof withState>;
beforeEach(() => {
  state = withState();
});
afterEach(() => state.done());

const on = (name: string) => {
  mkdirSync(join(state.dir, name), { recursive: true });
  return new AnswerRight(join(state.dir, name), name, { now: Date.now, sleep: async () => {} });
};
const settled = async () => true;

test("the posts that were printed go along with the right, back and forth", async () => {
  const [old, next] = [on("old"), on("next")];
  const [here, there] = [join(state.dir, "old"), join(state.dir, "next")];
  const now = Math.floor(Date.now() / 1000);
  const [a, b, dayOld] = [`C1:${now}.1`, `C1:${now}.2`, `C1:${now - 90_000}.1`];
  await old.takeAlone();
  saveShown(here, [a, dayOld]);
  writeFileSync(join(here, "inbound-last.json"), JSON.stringify({ at: now }));
  const file = join(state.dir, "given.json");
  writeFileSync(file, handoverText(await old.give("next", settled, 0)));
  await next.take(readHandover(file));
  expect([handedPosts(there), shownPosts(there)]).toEqual([[a], [a]]);
  expect(JSON.parse(readFileSync(join(there, "inbound-last.json"), "utf8"))).toEqual({ at: now });
  saveShown(there, [...shownPosts(there), b]);
  await old.take(await next.give("old", settled, 0));
  expect(handedPosts(here).toSorted()).toEqual([a, b]);
  expect(postId({ channel: "C1", ts: `${now}.1`, edited: "9.1" })).toBe(`${a}:9.1`);
});
