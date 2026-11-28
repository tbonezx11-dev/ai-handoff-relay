// Push channel test against a running `npm run dev` (http://localhost:8788). Uses only local test values.
// Starts dispatch/listen.mjs with a stub dispatcher and checks it is woken only when it should be.
//   node test/events.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const BASE = "http://localhost:8788";
const ROOT = new URL("..", import.meta.url).pathname;
const vars = Object.fromEntries(
  readFileSync(join(ROOT, ".dev.vars"), "utf8")
    .split("\n").filter((l) => l.includes("=")).map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]),
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const check = (label, ok, detail = "") => {
  if (!ok) throw new Error(`FAILED: ${label} ${detail}`);
  passed++;
  console.log(`ok  ${label}`);
};

// --- 1. Who may open the push channel -------------------------------------------------------------
const upgrade = (slug, token) =>
  fetch(`${BASE}/events/${slug}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
check("no token is refused", (await upgrade("code")).status === 401);
check("a wrong token is refused", (await upgrade("code", "x".repeat(40))).status === 401);
check("Codex's token is refused on Code's channel", (await upgrade("code", vars.TOKEN_CODEX)).status === 401);
check("chat apps have no push channel", (await upgrade("claude", vars.TOKEN_CODE)).status === 404);
check("the right token without a WebSocket upgrade gets 426", (await upgrade("code", vars.TOKEN_CODE)).status === 426);

// --- 2. A raw socket receives only its own agent's events -----------------------------------------
const heard = [];
const ws = new WebSocket(`${BASE.replace("http", "ws")}/events/code`, { headers: { Authorization: `Bearer ${vars.TOKEN_CODE}` } });
ws.addEventListener("message", (m) => heard.push(JSON.parse(String(m.data))));
await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
await sleep(300);
check("the channel says hello as Code", heard[0]?.type === "hello" && heard[0]?.agent === "Code", JSON.stringify(heard[0]));
ws.send('{"type":"ping"}');
await sleep(300);
check("ping is answered", heard.some((m) => m.type === "pong"));

// --- 3. The listener wakes the dispatcher at the right moments ------------------------------------
const dir = mkdtempSync(join(tmpdir(), "relay-events-"));
const STUB_LOG = join(dir, "runs.txt");
const runs = () => (existsSync(STUB_LOG) ? readFileSync(STUB_LOG, "utf8").trim().split("\n").filter(Boolean).length : 0);
const listener = spawn(process.execPath, [join(ROOT, "dispatch/listen.mjs"), "--relay", BASE, "--dispatch-cmd", join(ROOT, "test/stub-dispatch.mjs")], {
  env: { ...process.env, RELAY_TOKEN_CODE: vars.TOKEN_CODE, STUB_LOG },
  stdio: ["ignore", "pipe", "pipe"],
});
let listenLog = "";
listener.stdout.on("data", (d) => (listenLog += d));
listener.stderr.on("data", (d) => (listenLog += d));

try {
  await sleep(5000);
  check("listener connects and runs one catch-up dispatch", runs() === 1, `runs=${runs()}\n${listenLog}`);

  const connect = async (slug, token) => {
    const client = new Client({ name: `events-${slug}`, version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/${slug}`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return async (name, a) => JSON.parse((await client.callTool({ name, arguments: a })).content[0].text);
  };
  const codex = await connect("codex", vars.TOKEN_CODEX);
  const code = await connect("code", vars.TOKEN_CODE);

  const started = Date.now();
  const item = await codex("post_handoff", { to: "Code", type: "FYI", title: `Push test ${Date.now()}` });
  while (runs() < 2 && Date.now() - started < 10_000) await sleep(100);
  check("a new item to Code wakes the dispatcher within seconds", runs() === 2, `runs=${runs()}`);
  console.log(`    (woken ${((Date.now() - started) / 1000).toFixed(1)}s after posting, including the 3s debounce)`);
  check("the raw socket heard the event, with no title or text", heard.some((m) => m.type === "event" && m.id === item.id && !("title" in m) && !("why" in m)));

  await code("post_handoff", { to: "Codex", type: "FYI", title: "For Codex only" });
  await codex("reply", { id: item.id, note: "Sender note only." });
  await code("reply", { id: item.id, note: "Done here.", status: "Done" });
  await sleep(5000);
  check("items to others, replies and Code's own changes do not wake it", runs() === 2, `runs=${runs()}\n${listenLog}`);
  check("an item to Codex never reaches Code's socket", !heard.some((m) => m.type === "event" && m.to !== "Code"));
} finally {
  listener.kill("SIGTERM");
  ws.close();
}
console.log(`\n${passed} checks passed.`);
process.exit(0);
