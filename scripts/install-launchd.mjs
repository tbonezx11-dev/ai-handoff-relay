#!/usr/bin/env node
// Writes the two launchd jobs for this Mac from the templates in dispatch/launchd/, filling in this
// repo's folder, your home folder, the node you ran this with, and a PATH that finds `claude`.
// It only writes the .plist files; it prints the launchctl commands for you to run.
//
//   node scripts/install-launchd.mjs                       write both jobs
//   node scripts/install-launchd.mjs --prefix com.yourname label prefix (default: local.handoff-relay)
//   node scripts/install-launchd.mjs --only listen         write one job (dispatch or listen)
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const prefix = opt("--prefix") ?? "local.handoff-relay";
const jobs = opt("--only") ? [opt("--only")] : ["dispatch", "listen"];

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOME = homedir();
// Prefer the `node` on PATH (e.g. /opt/homebrew/bin/node), which survives upgrades; a versioned
// install path like .../Cellar/node/25.9.0/bin/node would break the jobs on the next upgrade.
let NODE = process.execPath;
try {
  NODE = execFileSync("/usr/bin/which", ["node"]).toString().trim() || NODE;
} catch {}

// The PATH launchd gives the jobs: the folders holding node and `claude`, then the system defaults.
const dirs = [dirname(NODE), join(HOME, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"];
try {
  dirs.unshift(dirname(execFileSync("/usr/bin/which", ["claude"]).toString().trim()));
} catch {
  console.warn("Note: `claude` was not found on your PATH. Install Claude Code, or set \"command\" in dispatch/config.json to its full path.");
}
const PATH = [...new Set([...dirs, "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");

const agents = join(HOME, "Library/LaunchAgents");
mkdirSync(agents, { recursive: true });
const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

for (const job of jobs) {
  if (!["dispatch", "listen"].includes(job)) throw new Error(`Unknown job "${job}": use dispatch or listen.`);
  const label = `${prefix}.${job}`;
  const plist = readFileSync(join(REPO, "dispatch/launchd", `relay-${job}.plist.template`), "utf8")
    .replaceAll("__LABEL__", xml(label))
    .replaceAll("__NODE__", xml(NODE))
    .replaceAll("__REPO__", xml(REPO))
    .replaceAll("__PATH__", xml(PATH))
    .replaceAll("__HOME__", xml(HOME));
  const target = join(agents, `${label}.plist`);
  writeFileSync(target, plist);
  console.log(`Wrote ${target}`);
  console.log(`  start: launchctl bootstrap gui/$(id -u) ${target}`);
  console.log(`  stop:  launchctl bootout gui/$(id -u)/${label}`);
  console.log(`  log:   ~/Library/Logs/relay-${job}.log`);
}
