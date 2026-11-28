#!/usr/bin/env node
// Creates the long random token for each command-line agent and stores it in two places, without
// ever printing it or writing it to a file:
//   - macOS Keychain, item relay-token-<agent> (read by the dispatcher, the listener and scripts/relay.mjs)
//   - the deployed Worker, secret TOKEN_<AGENT> (via `npx wrangler secret put`)
//
//   node scripts/make-tokens.mjs                  code, codex and agy
//   node scripts/make-tokens.mjs code             only the agents you name
//
// Running it again replaces the token, which disconnects that agent until both sides have the new one.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const ALL = ["code", "codex", "agy"];
const agents = process.argv.slice(2).length ? process.argv.slice(2) : ALL;
for (const agent of agents) {
  if (!ALL.includes(agent)) throw new Error(`Unknown agent "${agent}": use ${ALL.join(", ")}.`);
  const token = randomBytes(32).toString("base64url");
  // -U updates the item if it already exists.
  execFileSync("/usr/bin/security", ["add-generic-password", "-U", "-a", "handoff-relay", "-s", `relay-token-${agent}`, "-w", token]);
  execFileSync("npx", ["wrangler", "secret", "put", `TOKEN_${agent.toUpperCase()}`], { input: token, stdio: ["pipe", "inherit", "inherit"] });
  console.log(`relay-token-${agent}: saved in Keychain and set as Worker secret TOKEN_${agent.toUpperCase()}.`);
}
