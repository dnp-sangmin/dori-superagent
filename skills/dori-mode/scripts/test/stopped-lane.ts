import type { Lane } from "../src/registry.ts";

export const T0 = Date.parse("2026-01-01T12:00:00Z");
export const MIN = 60_000;

export const lane: Lane = {
  key: "report-lane",
  title: "reports",
  thread: "chat:team/1",
  sessionRef: { runtime: "hc", id: "t7" },
  brief: "/b.md",
  done: "file /done.md",
  openedAt: new Date(T0).toISOString(),
  reportProtocol: "jsonl-v1",
  status: "working",
};

export const PROVIDER_FAILED =
  " The model provider could not complete the request after 5 retries (network error).\n Cache hit 0.0%, 0.0s\n";
export const CAPPED = " Warning: Goal continuation blocked: continuation cap reached. Send any message to resume.\n";
/** omo's input box with what is typed in it, and the last line of the footer under it. */
export const box = (typed: string, footer: string): string =>
  `${"─".repeat(20)}\n❯ ${typed}\n${"─".repeat(20)}\n/tmp/w • 5.4K/200K\n${footer}\n`;
export const FAILED = "failed · provider_error";
export const CAP = "Goal blocked: continuation cap reached waiting_human · goal_blocked";
