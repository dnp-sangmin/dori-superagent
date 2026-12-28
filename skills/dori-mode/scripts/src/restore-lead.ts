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
  hcLead: string | undefined,
): { readonly back: number; readonly trouble: string; readonly text: string } => {
  const trouble = lines.filter((l) => !/^(LIVE|SKIPPED|WOKEN|REOPENED) /.test(l));
  const back = lines.filter((l) => /^(WOKEN|REOPENED) /.test(l)).length;
  const asleep = lines.filter((l) => l.startsWith("REOPENED ")).map((l) => l.split(" ")[1]);
  const waits = asleep.length ? ` Not woken, because paused or waiting: ${asleep.join(", ")}.` : "";
  const paused = lines.filter((l) => /^SKIPPED \S+ is paused/.test(l)).map((l) => l.split(" ")[1]);
  const left = paused.length ? ` Paused and not opened: ${paused.join(", ")}.` : "";
  // The woken are told by their wake text; these get none.
  const id =
    hcLead && asleep.length + paused.length
      ? ` Those lanes may still have an old terminal id of yours: with your answer tell them it is ${hcLead}.`
      : "";
  const names = trouble.length ? `: ${trouble.map((l) => l.split(" ", 2).join(" ")).join(", ")}` : "";
  const text = `[DORI] (restore) ${back} lanes are back in their own sessions, ${trouble.length} need a look${names}.${waits}${left}${id} Run dori boot before you go on.`;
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

/**
 * Who has the lead's terminal by now, when it is not the lead: hc gives old ids out again after a restart. A lead someone
 * started by hand has no label, so a missing one says nothing.
 */
export const leadTakenBy = async (
  { run, registry }: Pick<FlowDeps, "run" | "registry">,
  lead: SessionRef,
): Promise<string | undefined> => {
  const taken = (await registry.scan()).lanes.find(
    (l) => statusOf(l) !== "closed" && l.sessionRef && formatRef(l.sessionRef) === formatRef(lead),
  );
  if (taken) return `lane ${taken.key}`;
  const role = await hcLabels(run, lead).then(
    (labels) => labels?.["dori.role"],
    () => "not readable",
  );
  return role === "lead" ? undefined : role;
};

/** The lead hears once what came back and what did not; a run that found every lane in place says nothing. */
export const tellLead = async (
  { run, config, clock, registry }: FlowDeps,
  rts: ChosenRuntimes,
  journal: Journal,
  lines: string[],
): Promise<void> => {
  if (!config.leadPane) return;
  const { back, trouble, text: news } = leadNews(lines, rts.lead.kind === "hc" ? config.leadPane : undefined);
  if (trouble === "") journal.told = undefined; // the same trouble later on is news again
  // Nothing new, or the trouble the lead knows of. What it was not up to hear in an earlier run still goes.
  const quiet = back === 0 && (trouble === "" || journal.told === trouble);
  const text = [journal.owed, quiet || journal.owed?.includes(news) ? undefined : news].filter(Boolean).join(" ");
  if (!text) return;
  const lead: SessionRef = { runtime: rts.lead.kind, id: config.leadPane };
  const taken = await leadTakenBy({ run, registry }, lead);
  if (taken) {
    journal.owed = text;
    return void lines.push(`LEAD_NOT_TOLD ${formatRef(lead)} is ${taken} now`);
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
