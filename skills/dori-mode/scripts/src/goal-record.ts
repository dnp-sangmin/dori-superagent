import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

import { sessionDirFor, sessionFileStart } from "./session-id.ts";

// omo keeps each session's goal in <session dir>/extensions/goal/<session id>.json as { version: 1, goal: { status } },
// the record its "Pursuing goal" footer is drawn from. The footer depends on the pane's width (a narrow pane cuts it to
// "Pur..."); the record does not. A session is the lane's when it was created by this launch and its first user message
// is the launch prompt naming the lane, so another lane started in the same cwd at the same time never counts.
const CLOCK_SLACK_MS = 5_000;

type Entry = { readonly type?: unknown; readonly message?: { readonly role?: unknown; readonly content?: unknown } };

const firstUserText = (jsonl: string): string => {
  for (const line of jsonl.split("\n")) {
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue; // a blank line, or the last line while omo is still writing it
    }
    if (entry?.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    if (typeof content === "string") return content;
    return Array.isArray(content)
      ? content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("\n")
      : "";
  }
  return "";
};

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

/** The first (or last) `bytes` of a session file: some grow to hundreds of megabytes, and its first message is at the head. */
const readPart = (path: string, bytes: number, from: "head" | "tail"): string => {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const buffer = Buffer.alloc(bytes);
    const start = from === "head" ? 0 : Math.max(0, statSync(path).size - bytes);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, bytes, start));
  } finally {
    closeSync(fd);
  }
};
const HEAD_BYTES = 1 << 20;
const TAIL_BYTES = 1 << 23;

/** The omo session files for `cwd` with their ids; empty when another agent runs there or omo has not written one yet. */
const sessionsIn = (dir: string): { readonly name: string; readonly id: string; readonly at: number }[] => {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const session = sessionFileStart(name);
    return session ? [{ name, ...session }] : [];
  });
};

const namesLane = (path: string, key: string): boolean =>
  firstUserText(readPart(path, HEAD_BYTES, "head")).includes(`You are the ${key} lane`);

/** Whether the session's first user message is the launch prompt of lane `key`. */
export const sessionNamesLane = (sessionsDir: string, cwd: string, id: string, key: string): boolean => {
  const dir = sessionDirFor(sessionsDir, cwd);
  const file = sessionsIn(dir).find((s) => s.id === id);
  return file !== undefined && namesLane(join(dir, file.name), key);
};

/** The id of the newest omo session started for lane `key` in `cwd` since `since`: its first user message names the lane. */
export const laneSession = (sessionsDir: string, cwd: string, key: string, since: number): string | undefined => {
  const dir = sessionDirFor(sessionsDir, cwd);
  return sessionsIn(dir)
    .filter((s) => s.at >= since - CLOCK_SLACK_MS)
    .sort((a, b) => b.at - a.at)
    .find((s) => namesLane(join(dir, s.name), key))?.id;
};

/** The goal status omo keeps for a session (`active`, `paused`, `blocked`, ...); undefined when it has none. */
export const goalStatus = (sessionsDir: string, cwd: string, id: string): string | undefined => {
  const record = readText(
    join(sessionDirFor(sessionsDir, cwd), "extensions", "goal", `${encodeURIComponent(id)}.json`),
  );
  if (record === undefined) return undefined;
  try {
    const status = (JSON.parse(record) as { goal?: { status?: unknown } | null }).goal?.status;
    return typeof status === "string" ? status : undefined;
  } catch {
    return undefined; // a record caught mid-write reads as no goal here; the next check reads it again
  }
};

/** True when the session's file is not in the folder of `cwd` but in another one: omo keeps a session by where it ran. */
export const sessionElsewhere = (sessionsDir: string, cwd: string, id: string): boolean => {
  if (sessionsIn(sessionDirFor(sessionsDir, cwd)).some((s) => s.id === id)) return false;
  try {
    return readdirSync(sessionsDir).some((dir) => sessionsIn(join(sessionsDir, dir)).some((s) => s.id === id));
  } catch {
    return false; // no session store at all
  }
};

/** What dori itself sends under the lead's name: a wake after a restart, a nudge for silence, the receipt of a done claim. */
const AUTOMATIC = /^\s*\[LEAD\] (?:\(restore |your work thread has had no update|done claim recorded)/;

/** Whether the lead (a message that starts with `[LEAD]` or `[...-lead]`) spoke to the session after `since`. */
export const leadSpokeSince = (sessionsDir: string, cwd: string, id: string, since: number): boolean => {
  const dir = sessionDirFor(sessionsDir, cwd);
  const file = sessionsIn(dir).find((s) => s.id === id);
  if (!file) return false;
  return readPart(join(dir, file.name), TAIL_BYTES, "tail")
    .split("\n")
    .some((line) => {
      if (!line.includes("lead]") && !line.includes("LEAD]")) return false;
      const at = Date.parse(/"timestamp":"([^"]+)"/.exec(line)?.[1] ?? "");
      const said = firstUserText(line);
      return at > since && /^\s*\[(?:[\w-]+-)?lead\]/i.test(said) && !AUTOMATIC.test(said);
    });
};

/** Whether the end of a session's file holds `text`. */
export const sessionHolds = (sessionsDir: string, cwd: string, id: string, text: string): boolean => {
  const dir = sessionDirFor(sessionsDir, cwd);
  const file = sessionsIn(dir).find((s) => s.id === id);
  return file !== undefined && readPart(join(dir, file.name), TAIL_BYTES, "tail").includes(text);
};

/** True when the omo session this launch started for lane `key` in `cwd` holds an active goal. */
export const laneGoalActive = (sessionsDir: string, cwd: string, key: string, since: number): boolean => {
  const id = laneSession(sessionsDir, cwd, key, since);
  return id !== undefined && goalStatus(sessionsDir, cwd, id) === "active";
};
