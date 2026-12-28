import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  readonly run: Runner;
  readonly clock: Pick<Clock, "sleep">;
};

export const render = (table: readonly Service[], target: Target, home: string): Record<string, string> =>
  Object.assign(
    {},
    ...servicesFor(table, target === "launchd" ? "darwin" : "linux", home).map(
      target === "launchd" ? launchdFiles : systemdFiles,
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

const marked = (path: string): boolean => readFileSync(path, "utf8").split("\n", 3).join("\n").includes(MARK);
const SUFFIX: Readonly<Record<Target, RegExp>> = { launchd: /\.plist$/, systemd: /\.(service|timer|path)$/ };

/** The files here that `dori service` wrote. */
const written = (h: Host): string[] =>
  existsSync(h.dir)
    ? readdirSync(h.dir)
        .filter((f) => SUFFIX[h.target].test(f) && marked(join(h.dir, f)))
        .sort()
    : [];

async function must(h: Host, argv: readonly string[]): Promise<void> {
  const r = await h.run(argv);
  if (r.code !== 0) throw new ServiceError(`${argv.join(" ")}: ${r.err || r.out || `exit ${r.code}`}`);
}
const systemctl = async (h: Host, verb: readonly string[], units: readonly string[]): Promise<void> => {
  if (units.length > 0) await must(h, ["systemctl", "--user", ...verb, ...units]);
};
const agent = (h: Host, file: string): string => `gui/${h.uid}/${file.replace(SUFFIX.launchd, "")}`;

async function remove(h: Host, files: readonly string[]): Promise<void> {
  if (h.target === "systemd") await systemctl(h, ["disable", "--now"], files);
  else for (const f of files) await h.run(["launchctl", "bootout", agent(h, f)]); // not loaded is fine: it has to go
  for (const f of files) rmSync(join(h.dir, f), { force: true });
  if (h.target === "systemd" && files.length > 0) await must(h, ["systemctl", "--user", "daemon-reload"]);
}

async function load(h: Host, file: string): Promise<void> {
  const argv = ["launchctl", "bootstrap", `gui/${h.uid}`, join(h.dir, file)];
  // launchd is still ending the old one for a moment after bootout, and refuses the new one until then.
  for (let i = 0; i < 9 && (await h.run(argv)).code !== 0; i++) await h.clock.sleep(500);
  if ((await h.run(["launchctl", "print", agent(h, file)])).code !== 0) await must(h, argv);
}

/** Makes this machine run exactly the table's services. Running it again changes nothing and starts nothing twice. */
export async function install(table: readonly Service[], h: Host): Promise<string[]> {
  const services = servicesFor(table, h.target === "launchd" ? "darwin" : "linux", h.home);
  const files = render(table, h.target, h.home);
  const names = Object.keys(files);
  const at = (f: string): string => join(h.dir, f);
  const foreign = names.filter((f) => existsSync(at(f)) && !marked(at(f)));
  if (foreign.length > 0)
    throw new ServiceError(
      `not written by dori service, so nothing was changed: ${foreign.map(at).join(", ")}. Move it aside or rename the service.`,
    );
  const changed = names.filter((f) => !existsSync(at(f)) || readFileSync(at(f), "utf8") !== files[f]);
  const gone = written(h).filter((f) => !names.includes(f));
  // Neither system makes the folder of a log file; without it the service does not start.
  for (const file of services.flatMap((s) => [s.out, s.err])) if (file) mkdirSync(dirname(file), { recursive: true });
  await remove(h, gone);
  writeFiles(h.dir, Object.fromEntries(changed.map((f) => [f, files[f] ?? ""])));
  if (h.target === "launchd") {
    for (const f of names) {
      const loaded = (await h.run(["launchctl", "print", agent(h, f)])).code === 0;
      if (loaded && !changed.includes(f)) continue;
      if (loaded) await h.run(["launchctl", "bootout", agent(h, f)]);
      await load(h, f);
    }
  } else {
    await must(h, ["systemctl", "--user", "daemon-reload"]);
    const starters = services.map(starter);
    const atLogin = services.filter((s) => s.alsoAtLogin).map((s) => `${s.name}.service`);
    await systemctl(h, ["enable"], [...new Set([...starters, ...atLogin])]);
    const fresh = services.filter((s) => changed.some((f) => f.replace(SUFFIX.systemd, "") === s.name));
    // --no-block: a job that runs at login would otherwise hold the install until it is done.
    await systemctl(
      h,
      ["restart", "--no-block"],
      [...new Set(fresh.flatMap((s) => [starter(s), ...(s.alsoAtLogin ? [`${s.name}.service`] : [])]))],
    );
    // One that is down comes up again; a login service that ended stays ended.
    const down = services.filter((s) => !fresh.includes(s) && s.when !== "login").map(starter);
    await systemctl(h, ["start", "--no-block"], down);
  }
  return [`SERVICES ${services.length} changed=${changed.length} removed=${gone.length}`, ...(await lingerWarning(h))];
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
  return [`SERVICES 0 removed=${files.length}`];
}

type State = { readonly up: boolean; readonly text: string };

async function systemdState(h: Host, s: Service): Promise<State> {
  const read = async (unit: string): Promise<Record<string, string>> => {
    const keys = "ActiveState,SubState,Result,ExecMainStatus,NRestarts,NextElapseUSecRealtime,LoadState";
    const r = await h.run(["systemctl", "--user", "show", unit, `--property=${keys}`]);
    return Object.fromEntries(r.out.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  };
  const main = await read(`${s.name}.service`);
  const first = starter(s) === `${s.name}.service` ? main : await read(starter(s));
  const ended = s.when === "login" && main["ActiveState"] === "inactive" && main["Result"] === "success";
  return {
    up: (first["ActiveState"] === "active" || ended) && main["ActiveState"] !== "failed",
    text:
      first["LoadState"] === "not-found"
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
  const wanted = Object.keys(render(table, h.target, h.home));
  for (const f of written(h).filter((x) => !wanted.includes(x))) {
    ok = false;
    lines.push(`LEFT ${f}: not in the table; dori service install removes it`);
  }
  return { ok, lines: [...lines, ...(await lingerWarning(h))] };
}
