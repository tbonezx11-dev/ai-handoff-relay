#!/usr/bin/env node
// Call one Relay tool as a command-line agent, using that agent's token from macOS Keychain.
// For scripts and scheduled jobs that need to report into the Relay.
//
//   node scripts/relay.mjs code my_inbox '{}'
//   node scripts/relay.mjs code post_handoff '{"to":"Owner","type":"FYI","title":"..."}'
//
// Prints the tool's answer. Exits 1 if the Relay refuses the call.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const [agent, tool, json = "{}"] = process.argv.slice(2);
if (!["code", "codex", "agy"].includes(agent) || !tool) {
  console.error("Usage: node scripts/relay.mjs <code|codex|agy> <tool> '<json arguments>'");
  process.exit(2);
}
const relay = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../dispatch/config.json"), "utf8")).relay;
const token = execFileSync("/usr/bin/security", ["find-generic-password", "-s", `relay-token-${agent}`, "-w"]).toString().trim();
const client = new Client({ name: `relay-cli-${agent}`, version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${relay}/mcp/${agent}`), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
}));
const result = await client.callTool({ name: tool, arguments: JSON.parse(json) });
console.log(result.content?.[0]?.text ?? "");
await client.close();
process.exit(result.isError ? 1 : 0);
