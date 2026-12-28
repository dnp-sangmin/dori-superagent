/** dori right: which machine may answer, and handing that over. */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { AnswerRight, type Handover, machineName } from "./answer-right.ts";
import { type Cli, type Command, die } from "./cli-context.ts";
import type { DoriConfig } from "./config.ts";
import { type Clock, realClock, runtimesOf } from "./run.ts";

const machineId = (): string => {
  const given = process.env["DORI_MACHINE_ID"];
  if (given) return given;
  const file = "/etc/machine-id"; // a container often has none
  if (process.platform === "linux") return existsSync(file) ? readFileSync(file, "utf8") : "";
  const out = Bun.spawnSync(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"]).stdout.toString();
  return /"IOPlatformUUID" = "([^"]+)"/.exec(out)?.[1] ?? "";
};

/** The right this machine must hold before it writes; undefined when the config does not ask for one. */
export const answerRight = (config: DoriConfig, clock: Clock = realClock): AnswerRight | undefined =>
  config.answerRight === "required" ? new AnswerRight(config.stateDir, machineName(machineId()), clock) : undefined;

const SETTLE_MS = 5_000;

/** Idle on two looks in a row: a line a watch has just printed takes a moment to reach the lead. */
export const settledBy = (idle: () => Promise<boolean>, clock: Clock) => async (): Promise<boolean> => {
  const first = await idle();
  await clock.sleep(SETTLE_MS);
  return first && (await idle());
};

const leadIdle = ({ config, deps }: Cli) => {
  const lead = runtimesOf(deps).lead;
  return async () => {
    const { status } = await lead.probe({ runtime: lead.kind, id: config.leadPane });
    return status === "idle" || status === "done";
  };
};

const handoverFile = (config: DoriConfig, to: string) => join(config.stateDir, `answer-right-to-${to}.json`);

export const right: Command = async (cli) => {
  const { config, positionals, values, opt } = cli;
  const [verb, target] = positionals;
  const held = answerRight(config) ?? die('answerRight is not "required" in the config: this machine always answers');
  if (verb === undefined) {
    const { holder, epoch, to } = held.state();
    const who =
      holder === held.machine ? "this machine answers" : `this machine only waits${to ? ` (given to ${to})` : ""}`;
    console.log(`RIGHT machine=${held.machine} epoch=${epoch} ${who}`);
  } else if (verb === "give") {
    const to = target ?? die("usage: dori right give <machine> (the other machine prints its name with: dori right)");
    if (!config.leadPane && !values["lead-idle"])
      die(
        "no leadPane in the config: look at the lead yourself, and pass --lead-idle once it has answered everything it read",
      );
    if (!/^[0-9a-f]{12}$/.test(to)) die(`${to} is not a machine name: \`dori right\` on the other machine prints it`);
    const settled = values["lead-idle"] ? async () => true : settledBy(leadIdle(cli), realClock);
    const wait = Number(opt("wait") ?? 300);
    if (!(wait >= 0 && Number.isFinite(wait))) die("--wait must be a number of seconds");
    const handover = await held.give(to, settled, wait * 1000);
    const file = handoverFile(config, to);
    writeFileSync(file, JSON.stringify(handover), { mode: 0o600 });
    console.log(`GIVEN epoch=${handover.epoch} ${file}\nNobody answers until ${to} runs: dori right take <that file>`);
  } else if (verb === "take" && values["alone"]) {
    const given = await held.takeAlone();
    if (given) rmSync(handoverFile(config, given), { force: true });
    const other = given ? `${given}, where the file from here still works until then` : "the other one";
    console.log(`TAKEN this machine answers; run \`dori right drop\` on ${other}, before its Dori starts again`);
  } else if (verb === "take") {
    const file =
      target ?? die("usage: dori right take <file> | dori right take --alone (no other machine answers: I looked)");
    await held.take(JSON.parse(readFileSync(file, "utf8")) as Handover);
    console.log("TAKEN this machine answers");
  } else if (verb === "drop") {
    await held.drop();
    console.log("DROPPED this machine does not answer");
  } else die("usage: dori right [give <machine> [--wait SECONDS] [--lead-idle] | take <file> | take --alone | drop]");
};
