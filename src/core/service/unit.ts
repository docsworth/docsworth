import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { UserError } from "../errors.js";

// What the login service's unit says: the command (an absolute node and the CLI's own path,
// both recorded at install, since launchd and systemd don't read the shell's PATH) and the
// environment, which holds nothing secret. A launchd property list on macOS, a systemd user
// unit on Linux.

export class UnitError extends UserError {}

/** The service's name: launchd's Label and `<name>.plist`, systemd's `<name>.service`. */
export const SERVICE_NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;

export function serviceName(env: NodeJS.ProcessEnv = process.env): string {
  const name = env.DOCSWORTH_SERVICE_NAME || "docsworth";
  if (!SERVICE_NAME.test(name)) throw new UnitError(`DOCSWORTH_SERVICE_NAME must be lowercase letters, digits, dots and hyphens, at most 64`);
  return name;
}

export interface UnitSpec {
  name: string;
  /** The absolute node that runs the service. */
  node: string;
  /** The CLI's own absolute path (dist/cli.js). */
  cli: string;
  env: Record<string, string>;
  /** launchd only: where its output goes. */
  log?: string;
  /** launchd only: the port it opens on 127.0.0.1, and hands to each process it starts. */
  port?: number;
  /** launchd only: the Mac app this node and CLI are inside, which System Settings then names. */
  app?: string | null;
}

/** Set in a unit whose launchd hands over the port: the listening socket is the server's standard input. */
export const SOCKET_ON_STDIN = "DOCSWORTH_SOCKET_ON_STDIN";

export const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
/** Where Homebrew puts commands: on Apple silicon, and on Intel (and other installers' too). */
export const HOMEBREW_PATH = ["/opt/homebrew/bin", "/usr/local/bin"];

/** Kept from the installing shell when set, so the service and the CLI agree on where things are. */
export const CARRIED = ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "DOCSWORTH_GITHUB_API_URL"] as const;

/**
 * Never used by the service, wherever they come from: a token would act for every repo, and the
 * pin variable would override every repo's own pin (`git config docsworth.githubUser`). Leaving
 * them out of the unit isn't enough: launchctl setenv and a systemd user manager's environment
 * reach the process anyway, so `service run` removes them too (serviceEnv).
 */
export const NEVER = ["GITHUB_TOKEN", "GH_TOKEN", "DOCSWORTH_GITHUB_USER"] as const;

/** The environment the service builds each repo's identity with: its own, without NEVER. */
export function serviceEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of NEVER) delete out[k];
  return out;
}

/** The first executable `cmd` on `path`, or null. */
export function findOnPath(cmd: string, path: string | undefined): string | null {
  for (const dir of (path ?? "").split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, cmd);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      /* not here */
    }
  }
  return null;
}

/**
 * The identifier of the Mac app a CLI is inside, from that app's Info.plist (ours is XML), or null:
 * one installed from npm is in none, and its unit is what it always was.
 */
export function appAround(cli: string): string | null {
  const app = /^(.+?\.app)\/Contents\//.exec(cli)?.[1];
  if (!app) return null;
  try {
    return /<key>CFBundleIdentifier<\/key>\s*<string>([A-Za-z0-9.-]+)<\/string>/.exec(readFileSync(join(app, "Contents/Info.plist"), "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * The unit's environment, and what the installer should hear about the shell's. An app has no
 * shell's PATH to go by, so its service always looks where Homebrew installs, and first there
 * when macOS's own git is only the stub that offers the developer tools.
 */
export function unitEnv(env: NodeJS.ProcessEnv, found: { node: string; gh: string | null; app?: { systemGit: boolean } }): { vars: Record<string, string>; warnings: string[] } {
  const system = !found.app ? SYSTEM_PATH : found.app.systemGit ? [...SYSTEM_PATH, ...HOMEBREW_PATH] : [...HOMEBREW_PATH, ...SYSTEM_PATH];
  const path = [...new Set([dirname(found.node), ...(found.gh ? [dirname(found.gh)] : []), ...system])].join(":");
  const vars: Record<string, string> = { PATH: path };
  for (const k of CARRIED) if (env[k]) vars[k] = env[k]!;
  const warnings: string[] = [];
  const tokens = (["GITHUB_TOKEN", "GH_TOKEN"] as const).filter((k) => env[k]);
  if (tokens.length)
    warnings.push(`${tokens.join(" and ")} ${tokens.length > 1 ? "are" : "is"} set here, but the service won't use ${tokens.length > 1 ? "them" : "it"}: it asks gh for each GitHub repo's token`);
  if (env.DOCSWORTH_GITHUB_USER)
    warnings.push("DOCSWORTH_GITHUB_USER is set here, but the service ignores it: each repo's own pin applies (`git config docsworth.githubUser <login>` in the repo)");
  return { vars, warnings };
}

function checked(v: string, what: string): string {
  if (/[\n\r\0]/.test(v)) throw new UnitError(`${what} holds a line break or NUL, which the unit can't carry: ${JSON.stringify(v)}`);
  return v;
}

const xml = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const unxml = (v: string) => v.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

const command = (spec: UnitSpec) => [checked(spec.node, "node's path"), checked(spec.cli, "the CLI's path"), "service", "run"];

export function launchdPlist(spec: UnitSpec): string {
  const s = (v: string) => `<string>${xml(v)}</string>`;
  const held = spec.port !== undefined;
  const env = Object.entries({ ...spec.env, ...(held ? { [SOCKET_ON_STDIN]: "1" } : {}) }).map(([k, v]) => `\t\t<key>${xml(k)}</key>\n\t\t${s(checked(v, k))}`);
  const log = spec.log ? [`\t<key>StandardOutPath</key>\n\t${s(checked(spec.log, "the log's path"))}`, `\t<key>StandardErrorPath</key>\n\t${s(spec.log)}`] : [];
  // launchd holds the port for as long as the service is loaded, so it stays taken between two
  // processes. `Wait` hands over the listening socket itself, not each connection to it.
  const socket = held
    ? [
        "\t<key>Sockets</key>\n\t<dict>\n\t\t<key>Listeners</key>\n\t\t<dict>",
        `\t\t\t<key>SockNodeName</key>\n\t\t\t${s("127.0.0.1")}`,
        `\t\t\t<key>SockServiceName</key>\n\t\t\t${s(String(spec.port))}`,
        `\t\t\t<key>SockFamily</key>\n\t\t\t${s("IPv4")}`,
        `\t\t\t<key>SockType</key>\n\t\t\t${s("stream")}`,
        "\t\t</dict>\n\t</dict>",
        "\t<key>inetdCompatibility</key>\n\t<dict>\n\t\t<key>Wait</key>\n\t\t<true/>\n\t</dict>",
      ]
    : [];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `\t<key>Label</key>\n\t${s(spec.name)}`,
    ...(spec.app ? [`\t<key>AssociatedBundleIdentifiers</key>\n\t<array>\n\t\t${s(checked(spec.app, "the app's identifier"))}\n\t</array>`] : []),
    `\t<key>ProgramArguments</key>\n\t<array>\n${command(spec).map((a) => `\t\t${s(a)}`).join("\n")}\n\t</array>`,
    `\t<key>EnvironmentVariables</key>\n\t<dict>\n${env.join("\n")}\n\t</dict>`,
    "\t<key>RunAtLoad</key>\n\t<true/>",
    // Started again when it fails (a crash, a port in use), not when it stopped cleanly; then,
    // where launchd holds the port, the next connection to it does.
    "\t<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>",
    "\t<key>ThrottleInterval</key>\n\t<integer>30</integer>",
    ...socket,
    ...log,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/**
 * A systemd value in double quotes: `\` and `"` escaped, and `%` written `%%`, since systemd
 * expands specifiers (`%h`, `%p`) inside quotes too. In ExecStart, `$` is written `$$`, or
 * systemd would expand `$HOME` and `${USER}`; Environment= expands no variables.
 */
function quoted(v: string, inCommand: boolean): string {
  let q = v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  if (inCommand) q = q.replace(/\$/g, "$$$$");
  return `"${q}"`;
}

export function systemdUnit(spec: UnitSpec): string {
  return [
    "[Unit]",
    "Description=Docsworth: knowledge repos for the web app and the browser extension",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${command(spec)
      .map((a) => quoted(a, true))
      .join(" ")}`,
    ...Object.entries(spec.env).map(([k, v]) => `Environment=${quoted(`${k}=${checked(v, k)}`, false)}`),
    "Restart=on-failure",
    "RestartSec=30",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** One systemd value back from `quoted`. */
function unquoted(q: string, inCommand: boolean): string {
  let out = "";
  for (let i = 0; i < q.length; i++) {
    const c = q[i]!;
    if (c === "\\" && i + 1 < q.length) out += q[++i];
    else if (c === "%" && q[i + 1] === "%") out += q[i++];
    else if (inCommand && c === "$" && q[i + 1] === "$") out += q[i++];
    else out += c;
  }
  return out;
}

/** Each double-quoted value on a systemd line, as written by `quoted`. */
function quotedValues(line: string): string[] {
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
}

/** The port a unit has launchd hold, or null: one written before that, or systemd's. */
export function heldPort(text: string): number | null {
  const port = /<key>SockServiceName<\/key>\s*<string>(\d+)<\/string>/.exec(text)?.[1];
  return port === undefined ? null : Number(port);
}

/** The environment a unit this module wrote gives the service. */
export function recordedEnv(text: string, kind: "launchd" | "systemd"): Record<string, string> {
  if (kind === "launchd") {
    const vars = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1] ?? "";
    return Object.fromEntries([...vars.matchAll(/<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)].map((m) => [unxml(m[1]!), unxml(m[2]!)]));
  }
  const vars = [...text.matchAll(/^Environment=(.*)$/gm)].flatMap((m) => quotedValues(m[1]!).map((q) => unquoted(q, false)));
  return Object.fromEntries(vars.map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]));
}

/** The command and PATH a unit this module wrote records, or null if it can't be read. */
export function recordedCommand(text: string, kind: "launchd" | "systemd"): { node: string; cli: string; path: string | null } | null {
  if (kind === "launchd") {
    const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
    const strings = [...(args ?? "").matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unxml(m[1]!));
    const path = /<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(text)?.[1];
    return strings.length >= 2 ? { node: strings[0]!, cli: strings[1]!, path: path === undefined ? null : unxml(path) } : null;
  }
  const exec = /^ExecStart=(.*)$/m.exec(text)?.[1];
  const args = exec ? quotedValues(exec).map((v) => unquoted(v, true)) : [];
  const env = /^Environment=(.*)$/gm;
  let path: string | null = null;
  for (const m of text.matchAll(env)) {
    const v = quotedValues(m[1]!).map((q) => unquoted(q, false))[0];
    if (v?.startsWith("PATH=")) path = v.slice(5);
  }
  return args.length >= 2 ? { node: args[0]!, cli: args[1]!, path } : null;
}
