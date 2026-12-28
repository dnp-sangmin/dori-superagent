/** What the lead hears of a dori restore. */
import { formatRef, type SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import { hcLabels } from "./hc-labels.ts";
import { statusOf } from "./registry.ts";
import type { Journal } from "./restore-state.ts";
import type { ChosenRuntimes } from "./run.ts";
import { sendVerified } from "./sessions.ts";

/** What the lead is told of a run's lines. */
const leadNews = (
  lines: readonly string[],
): { readonly back: number; readonly trouble: string; readonly text: string } => {
  const trouble = lines.filter((l) => !/^(LIVE|SKIPPED|WOKEN|REOPENED) /.test(l));
  const back = lines.filter((l) => /^(WOKEN|REOPENED) /.test(l)).length;
  const asleep = lines.filter((l) => l.startsWith("REOPENED ")).map((l) => l.split(" ")[1]);
  const waits = asleep.length ? ` Not woken, because paused or waiting: ${asleep.join(", ")}.` : "";
  const paused = lines.filter((l) => /^SKIPPED \S+ is paused/.test(l)).map((l) => l.split(" ")[1]);
  const left = paused.length ? ` Paused and not opened: ${paused.join(", ")}.` : "";
  const names = trouble.length ? `: ${trouble.map((l) => l.split(" ", 2).join(" ")).join(", ")}` : "";
  const text = `[DORI] (restore) ${back} lanes are back in their own sessions, ${trouble.length} need a look${names}.${waits}${left} Run dori boot before you go on.`;
  // The same trouble again is no news, whatever else the run did and in whatever order it met it.
  return {
    back,
    trouble: trouble
      .map((l) => l.split(" ", 2).join(" "))
      .toSorted()
      .join(", "),
    text,
  };
};

/** The lead hears once what came back and what did not; a run that found every lane in place says nothing. */
export const tellLead = async (
  { run, config, clock, registry }: FlowDeps,
  rts: ChosenRuntimes,
  journal: Journal,
  lines: string[],
): Promise<void> => {
  const { back, trouble, text: news } = leadNews(lines);
  if (!config.leadPane) return;
  if (trouble === "") journal.told = undefined; // the same trouble later on is news again
  // Nothing new, or the trouble the lead knows of. What it was not up to hear in an earlier run still goes.
  const quiet = back === 0 && (trouble === "" || journal.told === trouble);
  const text = [journal.owed, quiet || journal.owed?.includes(news) ? undefined : news].filter(Boolean).join(" ");
  if (!text) return;
  const lead: SessionRef = { runtime: rts.lead.kind, id: config.leadPane };
  // hc gives old ids out again: the lead's may be another role's or a lane's by now.
  const role = await hcLabels(run, lead).then(
    (labels) => labels?.["dori.role"],
    () => "not readable",
  );
  const taken = (await registry.scan()).lanes.find(
    (l) => statusOf(l) !== "closed" && l.sessionRef && formatRef(l.sessionRef) === formatRef(lead),
  );
  if (taken || (role !== undefined && role !== "lead")) {
    journal.owed = text;
    return void lines.push(`LEAD_NOT_TOLD ${formatRef(lead)} is ${taken ? `lane ${taken.key}` : role} now`);
  }
  // Whatever goes wrong here, the report of the run is still printed.
  const sent = await sendVerified(rts, clock, lead, text).catch(() => "failed" as const);
  if (sent === "failed") {
    journal.owed = text;
    lines.push(`LEAD_NOT_TOLD ${formatRef(lead)} runs no agent; the next dori restore tells it`);
    return;
  }
  journal.owed = undefined;
  journal.told = trouble;
};
