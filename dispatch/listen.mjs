#!/usr/bin/env node
// Push listener: keeps one outbound WebSocket open to the Relay for each enabled agent and runs the
// normal dispatcher (dispatch.mjs) the moment a new item lands in that agent's inbox. No AI here,
// and no rules of its own: every hold (Needs Owner, untrusted sender, hop limit, daily cap) is still
// decided by dispatch.mjs. The 10-minute launchd poll stays on as a fallback.
//
// Nothing listens on the Mac: the connection goes out from here, so no ports or tunnels are opened.
//
//   node dispatch/listen.mjs                         normal run (launchd keeps it alive)
//   node dispatch/listen.mjs --dry-run               dispatch with --dry-run (changes nothing)
//   node dispatch/listen.mjs --relay URL             use another Relay (local testing)
//   node dispatch/listen.mjs --dispatch-cmd PATH     run PATH instead of dispatch.mjs (testing)
//
// Token: macOS Keychain item relay-token-<agent>, the same one dispatch.mjs uses. For local testing
// only, RELAY_TOKEN_<AGENT> in the environment overrides it.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG = JSON.parse(readFileSync(join(HERE, "config.json"), "utf8"));
const args = process.argv.slice(2);
const opt = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const DRY = args.includes("--dry-run");
const RELAY = (opt("--relay") ?? CONFIG.relay).replace(/\/+$/, "");
const DISPATCH = opt("--dispatch-cmd") ?? join(HERE, "dispatch.mjs");

const NAMES = { code: "Code", codex: "Codex", agy: "Agy" };
const DEBOUNCE_MS = 3_000; // a post plus its first reply arrive together; run once
const PING_MS = 30_000;
const SILENT_MS = 90_000; // no pong for this long: treat the connection as dead
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const LOCKED_RETRY_MS = 60_000;

const log = (...parts) => console.log(new Date().toISOString(), "[listen]", ...parts);

function token(slug) {
  const fromEnv = process.env[`RELAY_TOKEN_${slug.toUpperCase()}`];
  if (fromEnv) return fromEnv;
  return execFileSync("/usr/bin/security", ["find-generic-password", "-s", `relay-token-${slug}`, "-w"]).toString().trim();
}

// --- Running the dispatcher: one at a time, and never drop a wake-up ----------------------------
let running = false;
let pending = false;
let debounce;

function wake(reason) {
  log("wake:", reason);
  clearTimeout(debounce);
  debounce = setTimeout(runDispatch, DEBOUNCE_MS);
}

function runDispatch() {
  if (running) {
    pending = true;
    return;
  }
  running = true;
  pending = false;
  const argv = [DISPATCH, ...(DRY ? ["--dry-run"] : [])];
  const child = spawn(process.execPath, argv, { cwd: dirname(HERE), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => { output += d; process.stdout.write(d); });
  child.stderr.on("data", (d) => { output += d; process.stderr.write(d); });
  child.on("close", (code) => {
    running = false;
    log(`dispatch finished (exit ${code})`);
    // The launchd poll held the lock: this wake-up was not acted on, so try again shortly.
    if (/another dispatch run is still going/.test(output)) {
      setTimeout(() => wake("retry after lock"), LOCKED_RETRY_MS);
    } else if (pending) {
      wake("event arrived during the last run");
    }
  });
}

// --- One connection per agent, reconnecting with backoff ----------------------------------------
function listen(slug) {
  const name = NAMES[slug];
  const url = `${RELAY.replace(/^http/, "ws")}/events/${slug}`;
  let backoff = BACKOFF_MIN_MS;

  const connect = () => {
    let secret;
    try {
      secret = token(slug);
    } catch (error) {
      log(slug, "no token in Keychain; retrying later:", error.message);
      return retry();
    }
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${secret}` } });
    let lastHeard = Date.now();
    let pinger;

    ws.addEventListener("open", () => {
      log(slug, "connected", url);
      backoff = BACKOFF_MIN_MS;
      lastHeard = Date.now();
      pinger = setInterval(() => {
        if (Date.now() - lastHeard > SILENT_MS) {
          log(slug, "no answer from the Relay; reconnecting");
          ws.close();
          return;
        }
        try { ws.send('{"type":"ping"}'); } catch {}
      }, PING_MS);
      // Anything that arrived while disconnected is picked up by one catch-up run.
      wake(`${slug} (re)connected`);
    });

    ws.addEventListener("message", (message) => {
      lastHeard = Date.now();
      let data;
      try { data = JSON.parse(String(message.data)); } catch { return; }
      if (data.type !== "event") return;
      // Only a newly posted item can be dispatched (nothing ever moves back to Open), so claims,
      // replies and the agent's own changes are logged but do not start a run.
      if (data.to !== name || data.by === name || data.event !== "posted" || data.status !== "Open") {
        log(slug, "event", data.id, data.event, data.status, "(nothing to run)");
        return;
      }
      wake(`${slug} ${data.id} ${data.event}`);
    });

    ws.addEventListener("close", (event) => {
      clearInterval(pinger);
      log(slug, `disconnected (code ${event.code}${event.reason ? `, ${event.reason}` : ""})`);
      retry();
    });
    ws.addEventListener("error", (event) => {
      log(slug, "connection error:", event.message ?? event.error?.message ?? "unknown");
    });
  };

  const retry = () => {
    const delay = Math.round(backoff * (0.5 + Math.random()));
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    log(slug, `reconnecting in ${Math.round(delay / 1000)}s`);
    setTimeout(connect, delay);
  };

  connect();
}

const slugs = CONFIG.enabled.filter((slug) => slug in NAMES);
if (!slugs.length) {
  log("no enabled agents in config.json; nothing to listen for");
  process.exit(0);
}
log(`starting for ${slugs.join(", ")} against ${RELAY}${DRY ? " (dry run)" : ""}`);
for (const slug of slugs) listen(slug);
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => { log("stopping"); process.exit(0); });
