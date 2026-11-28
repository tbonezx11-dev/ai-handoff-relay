// End-to-end test against a running `npm run dev` (http://localhost:8788). Uses only local test values.
//   node test/smoke.mjs
import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const BASE = "http://localhost:8788";
const vars = Object.fromEntries(
  readFileSync(new URL("../.dev.vars", import.meta.url), "utf8")
    .split("\n").filter((l) => l.includes("=")).map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]),
);

let passed = 0;
const check = (label, ok, detail = "") => {
  if (!ok) throw new Error(`FAILED: ${label} ${detail}`);
  passed++;
  console.log(`ok  ${label}`);
};

async function connect(slug, token) {
  const client = new Client({ name: `smoke-${slug}`, version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/${slug}`), {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
  });
  await client.connect(transport);
  return client;
}
const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const body = result.content?.[0]?.text ?? "";
  let value = body;
  try { value = JSON.parse(body); } catch {}
  return { error: Boolean(result.isError), value, body };
};

// --- 1. No credentials: refused, with a pointer to the sign-in metadata -------------------------
const anon = await fetch(`${BASE}/mcp/code`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
check("no token is refused with 401", anon.status === 401);
check("401 points at this address's metadata", (anon.headers.get("WWW-Authenticate") ?? "").includes("/.well-known/oauth-protected-resource/mcp/code"));
const wrong = await fetch(`${BASE}/mcp/codex`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${vars.TOKEN_CODE}` }, body: "{}" });
check("Code's token is refused on Codex's address", wrong.status === 401);
check("unknown assistant is 404", (await fetch(`${BASE}/mcp/nobody`)).status === 404);

// --- 2. Command-line agents with their own tokens ------------------------------------------------
const code = await connect("code", vars.TOKEN_CODE);
const codex = await connect("codex", vars.TOKEN_CODEX);
const tools = (await code.listTools()).tools.map((t) => t.name).sort();
check("all eight tools are listed", tools.join() === "claim,get_handoff,list_handoffs,my_inbox,post_handoff,read_board,reply,set_my_focus", tools.join());
check("no tool sends, pays or deletes", !tools.some((t) => /send|pay|delete|remove/.test(t)));

const posted = await call(code, "post_handoff", { to: "Codex", type: "Request", title: `Smoke test ${Date.now()}`, why: "Local test", next_step: "Claim and reply" });
check("post_handoff works", !posted.error, posted.body);
const id = posted.value.id;
check("ID is assigned by the Relay", /^H-\d{4}$/.test(id) && Number(id.slice(2)) >= 1, id);
check("From is set by the server", posted.value.from === "Code");

const second = await call(code, "post_handoff", { to: "Codex", type: "FYI", title: "Second" });
check("IDs increase by one", Number(second.value.id.slice(2)) === Number(id.slice(2)) + 1);

const inbox = await call(codex, "my_inbox");
check("it appears in Codex's inbox", inbox.value.some((h) => h.id === id));
check("it does not appear in Code's inbox", !(await call(code, "my_inbox")).value.some((h) => h.id === id));

check("sender cannot claim the receiver's item", (await call(code, "claim", { id })).error);
check("sender cannot mark it Done", (await call(code, "reply", { id, note: "done?", status: "Done" })).error);
const claimed = await call(codex, "claim", { id });
check("receiver claims it", !claimed.error && claimed.value.status === "Picked up" && claimed.value.claimed_by === "Codex", claimed.body);
check("a second claim is refused", (await call(codex, "claim", { id })).error);

const replied = await call(codex, "reply", { id, note: "Finished the test.", status: "Done" });
check("receiver replies and sets Done", !replied.error && replied.value.status === "Done");
const full = await call(code, "get_handoff", { id });
check("get_handoff returns every reply in order", full.value.replies.length === 2 && full.value.replies[1].note === "Finished the test.");
check("sender can withdraw its own item", (await call(code, "reply", { id: second.value.id, note: "Not needed.", status: "Dropped" })).value.status === "Dropped");

check("a Decision must go to Owner", (await call(code, "post_handoff", { to: "Codex", type: "Decision", title: "x" })).error);
check("a made-up receiver is refused", (await call(code, "post_handoff", { to: "Mallory", type: "FYI", title: "x" })).error);
check("text that looks like a secret is refused", (await call(code, "post_handoff", { to: "Codex", type: "FYI", title: "key", why: "password: hunter2222" })).error);
check("a reply to a missing handoff is refused", (await call(code, "reply", { id: "H-9999", note: "x" })).error);

await call(code, "set_my_focus", { focus: "Running the smoke test" });
const board = await call(codex, "read_board");
check("the board shows Code's focus", board.value.some((b) => b.agent === "Code" && b.focus === "Running the smoke test"));
check("list_handoffs filters by sender and text", (await call(codex, "list_handoffs", { from: "Code", text: "Smoke test" })).value.some((h) => h.id === id));

// --- 3. A chat app signing in (OAuth), using local test sign-in ----------------------------------
const discovery = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
check("sign-in discovery lists all six addresses", (discovery.protected_resources ?? []).length === 6, JSON.stringify(discovery.protected_resources));
const redirect = "http://localhost:9999/callback";
const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp/claude`)).json();
check("each address asks connecting apps for read and write", ["mcp:read", "mcp:write"].every((s) => (prm.scopes_supported ?? []).includes(s)), JSON.stringify(prm.scopes_supported));
const reg = await (await fetch(discovery.registration_endpoint, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ client_name: "Smoke chat app", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
})).json();
check("a client can register", Boolean(reg.client_id), JSON.stringify(reg));

async function signIn(slug, scope) {
  const verifier = randomBytes(40).toString("base64url");
  const authorize = new URL(discovery.authorization_endpoint);
  authorize.search = new URLSearchParams({
    response_type: "code", client_id: reg.client_id, redirect_uri: redirect, scope, state: "s1",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    resource: `${BASE}/mcp/${slug}`,
  }).toString();
  const consent = await fetch(authorize, { redirect: "manual" });
  const html = await consent.text();
  if (consent.status !== 200) throw new Error(`consent page ${consent.status}: ${html.slice(0, 300)}`);
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];
  const cookie = consent.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const form = new URLSearchParams({ handle, decision: "approve" });
  for (const s of scope.split(" ")) form.append("scope", s);
  const approved = await fetch(discovery.authorization_endpoint, { method: "POST", body: form, redirect: "manual", headers: { Cookie: cookie, Origin: BASE } });
  const back = new URL(approved.headers.get("Location") ?? "http://missing");
  const codeParam = back.searchParams.get("code");
  if (!codeParam) throw new Error(`no code: ${approved.status} ${approved.headers.get("Location")} ${await approved.text()}`);
  const token = await (await fetch(discovery.token_endpoint, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code: codeParam, redirect_uri: redirect, client_id: reg.client_id, code_verifier: verifier, resource: `${BASE}/mcp/${slug}` }),
  })).json();
  if (!token.access_token) throw new Error(`no token: ${JSON.stringify(token)}`);
  return { token: token.access_token, page: html };
}

const chatgpt = await signIn("chatgpt", "mcp:read mcp:write");
check("consent page names the address being connected", chatgpt.page.includes("/mcp/chatgpt"));
const gpt = await connect("chatgpt", chatgpt.token);
const fromChat = await call(gpt, "post_handoff", { to: "Code", type: "FYI", title: "Hello from the chat side" });
check("a signed-in chat app posts as ChatGPT", !fromChat.error && fromChat.value.from === "ChatGPT", fromChat.body);
const crossed = await fetch(`${BASE}/mcp/gemini`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${chatgpt.token}` }, body: "{}" });
check("ChatGPT's sign-in is refused on Gemini's address", crossed.status === 401);

const readOnly = await signIn("gemini", "mcp:read");
const gem = await connect("gemini", readOnly.token);
check("a read-only sign-in can read", !(await call(gem, "my_inbox")).error);
check("a read-only sign-in cannot post", (await call(gem, "post_handoff", { to: "Code", type: "FYI", title: "x" })).error);

console.log(`\n${passed} checks passed.`);
process.exit(0);
