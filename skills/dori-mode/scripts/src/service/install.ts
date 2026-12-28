import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Clock, Runner } from "../run.ts";
import { launchdFiles } from "./launchd.ts";
import { starter, systemdFiles } from "./systemd.ts";
import { MARK, type Service, ServiceError, servicesFor } from "./table.ts";

export type Target = "launchd" | "systemd";
export type Host = {
  readonly target: Target;
  readonly home: string;
  /** Where the user's launchd agents or systemd units live. */
  readonly dir: string;
  readonly uid: number;
  readonly user: string;
  /** The machine's time zone, when it is known. */
  readonly zone?: string | undefined;
  readonly run: Runner;
  readonly clock: Pick<Clock, "sleep">;
};

export const render = (
  table: readonly Service[],
  target: Target,
  home: string,
  zone?: string,
): Record<string, string> =>
  Object.assign(
    {},
    ...servicesFor(table, target === "launchd" ? "darwin" : "linux", home).map((s) =>
      target === "launchd" ? launchdFiles(s, zone) : systemdFiles(s),
    ),
  );

/** Written whole or not at all, and readable by this user only: `env` may hold what others should not read. */
export function writeFiles(dir: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const tmp = join(dir, `.${name}.${process.pid}.tmp`);
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, join(dir, name));
  }
}

/** Anything with this name, a link to nowhere included. */
const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const marked = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isFile() === true &&
  readFileSync(path, "utf8").split("\n", 3).join("\n").includes(MARK);
const SUFFIX: Readonly<Record<Target, RegExp>> = { launchd: /\.plist$/, systemd: /\.(service|timer|path)$/ };

/** The files here that `dori service` wrote. */
const written = (h: Host): string[] =>
  existsSync(h.dir)
    ? readdirSync(h.dir)
        .filter((f) => SUFFIX[h.target].test(f) && marked(join(h.dir, f)))
        .sort()
    : [];

/**
 * Files written but not yet taken over by the supervisor. An install that failed in between leaves the list, so the
 * next one finishes the job instead of reading the new files as nothing to do.
 */
const pendingFile = (h: Host): string => join(h.dir, ".dori-service.pending");
const pending = (h: Host): string[] =>
  existsSync(pendingFile(h)) ? readFileSync(pendingFile(h), "utf8").split("\n").filter(Boolean) : [];

async function must(h: Host, argv: readonly string[]): Promise<void> {
  const r = await h.run(argv);
  if (r.code !== 0) throw new ServiceError(`${argv.join(" ")}: ${r.err || r.out || `exit ${r.code}`}`);
}
const systemctl = async (h: Host, verb: readonly string[], units: readonly string[]): Promise<void> => {
  if (units.length > 0) await must(h, ["systemctl", "--user", ...verb, ...units]);
};
const agent = (h: Host, file: string): string => `gui/${h.uid}/${file.replace(SUFFIX.launchd, "")}`;

const STOP_WAIT = 60;
const loaded = async (h: Host, file: string): Promise<boolean> =>
  (await h.run(["launchctl", "print", agent(h, file)])).code === 0;

/** bootout only asks: the old agent is there until its program has ended, and a new one is refused until then. */
async function unload(h: Host, file: string): Promise<void> {
  if (!(await loaded(h, file))) return;
  await h.run(["launchctl", "bootout", agent(h, file)]);
  for (let i = 0; i < STOP_WAIT; i++) {
    if (!(await loaded(h, file))) return;
    await h.clock.sleep(500);
  }
  throw new ServiceError(`${file} is still ending after ${STOP_WAIT / 2} s; run dori service install again`);
}

async function remove(h: Host, files: readonly string[]): Promise<void> {
  if (h.target === "systemd") await systemctl(h, ["disable", "--now"], files);
  else for (const f of files) await unload(h, f);
  for (const f of files) rmSync(join(h.dir, f), { force: true });
  if (h.target === "systemd" && files.length > 0) await must(h, ["systemctl", "--user", "daemon-reload"]);
}

/** Makes this machine run exactly the table's services. Running it again changes nothing and starts nothing twice. */
export async function install(table: readonly Service[], h: Host): Promise<string[]> {
  const services = servicesFor(table, h.target === "launchd" ? "darwin" : "linux", h.home);
  const files = render(table, h.target, h.home, h.zone);
  const names = Object.keys(files);
  const at = (f: string): string => join(h.dir, f);
  const foreign = names.filter((f) => present(at(f)) && !marked(at(f)));
  if (foreign.length > 0)
    throw new ServiceError(
      `not written by dori service, so nothing was changed: ${foreign.map(at).join(", ")}. Move it aside or rename the service.`,
    );
  const before = new Map(names.filter((f) => present(at(f))).map((f) => [f, readFileSync(at(f), "utf8")]));
  const changed = names.filter((f) => before.get(f) !== files[f]);
  const gone = written(h).filter((f) => !names.includes(f));
  const fresh = [...new Set([...changed, ...pending(h).filter((f) => names.includes(f))])];
  // Neither system makes the folder of a log file; without it the service does not start.
  for (const file of services.flatMap((s) => [s.out, s.err])) if (file) mkdirSync(dirname(file), { recursive: true });
  mkdirSync(h.dir, { recursive: true });
  if (fresh.length > 0) writeFileSync(pendingFile(h), `${fresh.join("\n")}\n`);
  // A service that started by itself and is now started by a timer would go on running, and block the timer's start.
  const starts = (text: string | undefined): boolean => text?.includes("\n[Install]\n") === true;
  if (h.target === "systemd")
    await systemctl(
      h,
      ["disable", "--now"],
      changed.filter((f) => starts(before.get(f)) && !starts(files[f])),
    );
  await remove(h, gone);
  writeFiles(h.dir, Object.fromEntries(changed.map((f) => [f, files[f] ?? ""])));
  if (h.target === "launchd") {
    for (const f of names) {
      if (fresh.includes(f)) await unload(h, f);
      else if (await loaded(h, f)) continue;
      await must(h, ["launchctl", "bootstrap", `gui/${h.uid}`, at(f)]);
    }
  } else {
    await must(h, ["systemctl", "--user", "daemon-reload"]);
    const own = (s: Service): string[] => [...new Set([starter(s), ...(s.alsoAtLogin ? [`${s.name}.service`] : [])])];
    await systemctl(h, ["enable"], services.flatMap(own));
    const isFresh = (s: Service): boolean => fresh.some((f) => f.replace(SUFFIX.systemd, "") === s.name);
    // --no-block: a job that runs at login would otherwise hold the install until it is done.
    await systemctl(h, ["restart", "--no-block"], services.filter(isFresh).flatMap(own));
    // One that is down comes up again; a login service that ended stays ended.
    const down = services.filter((s) => !isFresh(s) && s.when !== "login").map(starter);
    await systemctl(h, ["start", "--no-block"], down);
  }
  rmSync(pendingFile(h), { force: true });
  return [`SERVICES ${services.length} changed=${fresh.length} removed=${gone.length}`, ...(await lingerWarning(h))];
}

/** Without lingering, systemd ends a user's services at the last logout and starts none at boot. */
async function lingerWarning(h: Host): Promise<string[]> {
  if (h.target !== "systemd") return [];
  const r = await h.run(["loginctl", "show-user", h.user, "--property=Linger", "--value"]);
  return r.out === "yes"
    ? []
    : [
        `WARN lingering is off: these stop when you log out and do not start at boot. Run: sudo loginctl enable-linger ${h.user}`,
      ];
}

export async function uninstall(h: Host): Promise<string[]> {
  const files = written(h);
  await remove(h, files);
  rmSync(pendingFile(h), { force: true });
  return [`SERVICES 0 removed=${files.length}`];
}

type State = { readonly up: boolean; readonly text: string };

async function systemdState(h: Host, s: Service): Promise<State> {
  const read = async (unit: string): Promise<Record<string, string>> => {
    const keys = "ActiveState,SubState,Result,ExecMainStatus,NRestarts,NextElapseUSecRealtime,LoadState,UnitFileState";
    const r = await h.run(["systemctl", "--user", "show", unit, `--property=${keys}`]);
    return Object.fromEntries(r.out.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  };
  const main = await read(`${s.name}.service`);
  const first = starter(s) === `${s.name}.service` ? main : await read(starter(s));
  const known =
    main["LoadState"] === "loaded" && first["LoadState"] === "loaded" && first["UnitFileState"] === "enabled";
  const ended = s.when === "login" && main["ActiveState"] === "inactive" && main["Result"] === "success";
  return {
    up: known && (first["ActiveState"] === "active" || ended) && main["ActiveState"] !== "failed",
    text: !known
      ? "not installed"
      : `${first["ActiveState"]}/${first["SubState"]} result=${main["Result"]} exit=${main["ExecMainStatus"]} restarts=${main["NRestarts"]}${first["NextElapseUSecRealtime"] ? ` next="${first["NextElapseUSecRealtime"]}"` : ""}`,
  };
}

async function launchdState(h: Host, s: Service): Promise<State> {
  const r = await h.run(["launchctl", "print", `gui/${h.uid}/${s.name}`]);
  if (r.code !== 0) return { up: false, text: "not installed" };
  const field = (name: string): string => new RegExp(`^\\t${name} = (.+)$`, "m").exec(r.out)?.[1] ?? "-";
  const exit = field("last exit code");
  return {
    up: s.when === "always" ? field("state") === "running" : /^(?:0|-|\(never exited\))$/.test(exit),
    text: `${field("state")} exit=${exit} runs=${field("runs")}`,
  };
}

/** One line for each service of the table, then the files here that no longer belong to one. */
export async function status(table: readonly Service[], h: Host): Promise<{ ok: boolean; lines: string[] }> {
  const services = servicesFor(table, h.target === "launchd" ? "darwin" : "linux", h.home);
  const lines: string[] = [];
  let ok = true;
  for (const s of services) {
    const state = h.target === "systemd" ? await systemdState(h, s) : await launchdState(h, s);
    ok &&= state.up;
    lines.push(`${state.up ? "UP" : "DOWN"} ${s.name} ${state.text}`);
  }
  const wanted = Object.keys(render(table, h.target, h.home, h.zone));
  for (const f of written(h).filter((x) => !wanted.includes(x))) {
    ok = false;
    lines.push(`LEFT ${f}: not in the table; dori service install removes it`);
  }
  if (pending(h).length > 0) {
    ok = false;
    lines.push("UNFINISHED: the last dori service install failed part way; run it again");
  }
  return { ok, lines: [...lines, ...(await lingerWarning(h))] };
}
