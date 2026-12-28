import { readFileSync } from "node:fs";
import { join } from "node:path";

import { replaceDurably } from "./durable-file.ts";
import { AnswerRightError } from "./messenger/http.ts";
import type { LedgerThread } from "./messenger/thread-ledger.ts";

/**
 * What one machine hands the next: the right itself, how far every followed thread was read, when the last whole poll
 * began, and the posts printed in the last day.
 */
export type Handover = {
  readonly to: string;
  readonly epoch: number;
  readonly threads: readonly LedgerThread[];
  readonly at?: number;
  readonly shown: readonly string[];
};

export const threadPlaces = (stateDir: string): LedgerThread[] => {
  const path = join(stateDir, "slack-threads.json");
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LedgerThread[];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new AnswerRightError(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
};

const isPlace = (t: unknown): boolean => {
  const { channel, rootTs, seenTs } = (t ?? {}) as Record<string, unknown>;
  return [channel, rootTs, seenTs].every((part) => typeof part === "string");
};

/** Counts up when what is handed over changes. A machine that drops a field it does not know answers posts twice. */
const FORMAT = 2;
const KEYS = { file: ["format", "to", "epoch", "read"], read: ["threads", "at", "shown"] } as const;

/** What was read has a level of its own: the first version, which checks no number, then refuses the file as well. */
export const handoverText = ({ to, epoch, ...read }: Handover): string =>
  JSON.stringify({ format: FORMAT, to, epoch, read });

/** The file was copied by hand, so it may be missing, cut short, another one, or from another version of Dori. */
export const readHandover = (path: string): Handover => {
  let got: Record<string, unknown>;
  try {
    got = Object(JSON.parse(readFileSync(path, "utf8"))) as Record<string, unknown>;
  } catch (e) {
    throw new AnswerRightError(`cannot read the hand-over ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const { format, to, epoch } = got;
  if (typeof to !== "string" || !Number.isFinite(epoch))
    throw new AnswerRightError(`${path} is not a whole hand-over file: copy it again`);
  const read = Object(got["read"]) as Record<string, unknown>;
  const unknown = [
    ...Object.keys(got).filter((k) => !(KEYS.file as readonly string[]).includes(k)),
    ...Object.keys(read).filter((k) => !(KEYS.read as readonly string[]).includes(k)),
  ];
  if (format !== FORMAT || unknown.length)
    throw new AnswerRightError(
      `the hand-over ${path} is from another version of Dori (format ${String(format)}, not ${FORMAT}${unknown.length ? `; unknown: ${unknown.join(", ")}` : ""}); nothing changed here. Put the same version on both machines, run the same \`dori right give\` again on the other one, and take the new file`,
    );
  const { threads, at, shown } = read;
  const whole =
    Array.isArray(threads) &&
    threads.every(isPlace) &&
    (at === undefined || Number.isFinite(at)) &&
    Array.isArray(shown) &&
    shown.every((id) => typeof id === "string");
  if (!whole) throw new AnswerRightError(`${path} is not a whole hand-over file: copy it again`);
  return { to, epoch, ...read } as Handover;
};

const DAY_S = 86_400;
const SHOWN = "inbound-shown.json";
const HANDED = "inbound-handed.json";
const LAST = "inbound-last.json";
const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new AnswerRightError(`cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
};
/** An edit is a post of its own: the same ts, printed again. */
export const postId = (i: {
  readonly channel: string;
  readonly ts: string;
  readonly edited?: string | undefined;
}): string => `${i.channel}:${i.ts}${i.edited ? `:${i.edited}` : ""}`;

const posts = (stateDir: string, file: string): readonly string[] =>
  (readJson(join(stateDir, file)) as string[] | undefined) ?? [];
/** What this machine printed in the last day, and what the ones before it had: it goes along with the right. */
export const shownPosts = (stateDir: string): readonly string[] => posts(stateDir, SHOWN);
/** What another machine had printed when it gave the right here. A restart prints its own posts again, never these. */
export const handedPosts = (stateDir: string): readonly string[] => posts(stateDir, HANDED);

export const saveShown = (stateDir: string, ids: Iterable<string>, now = Date.now()): void => {
  const recent = [...new Set(ids)].filter((id) => Number(id.split(":")[1]) >= now / 1000 - DAY_S);
  replaceDurably(join(stateDir, SHOWN), recent);
};

export const readTo = (stateDir: string): Pick<Handover, "at" | "shown"> => {
  const at = (readJson(join(stateDir, LAST)) as { at?: number } | undefined)?.at;
  return { ...(typeof at === "number" ? { at } : {}), shown: shownPosts(stateDir) };
};

export const takeOver = (stateDir: string, { threads, at, shown }: Handover): void => {
  replaceDurably(join(stateDir, "slack-threads.json"), threads);
  if (at !== undefined) replaceDurably(join(stateDir, LAST), { at });
  replaceDurably(join(stateDir, HANDED), shown);
  saveShown(stateDir, [...shownPosts(stateDir), ...shown]);
};
