// The Relay: one shared handoff inbox for one person's AI assistants, served as an MCP server.
//
//   /mcp/claude  /mcp/chatgpt  /mcp/gemini      chat apps: OAuth sign-in, limited to the owner
//   /mcp/code    /mcp/codex    /mcp/agy         command-line agents: OAuth, or a per-agent token
//   /events/code /events/codex /events/agy      push channel (WebSocket) for those agents, token only
//
// The path decides the caller's name. A token granted for one path is refused on the others,
// so no assistant can post as another.
import { OAuthAuthorizationServer, OAuthResourceServer, insufficientScope } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp";
import { handleAuthorize, handleCallback, SCOPES } from "./auth";
import { publish, toEvent } from "./events";
import { AGENTS, Store, type Name } from "./store";
import { buildServer } from "./tools";

export interface Env {
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  PUBLIC_URL: string;
  ALLOWED_GITHUB_LOGIN: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** "1" skips GitHub sign-in, and only when PUBLIC_URL is a loopback address. Never set in production. */
  DEV_SIGNIN?: string;
  /** Long random tokens for the command-line agents, kept in macOS Keychain on the Mac. */
  TOKEN_CODE?: string;
  TOKEN_CODEX?: string;
  TOKEN_AGY?: string;
  /** Push channel: tells connected command-line agents the moment a handoff to them changes. */
  EVENTS?: DurableObjectNamespace;
}

export { RelayEvents } from "./events";

const CLI_TOKENS: Record<string, keyof Env> = { code: "TOKEN_CODE", codex: "TOKEN_CODEX", agy: "TOKEN_AGY" };

function serveMcp(request: Request, env: Env, ctx: ExecutionContext, slug: string, canWrite: boolean) {
  const name: Name = AGENTS[slug];
  const store = new Store(env.DB);
  const onChange = (event: string, handoff: Parameters<typeof toEvent>[1]) => publish(env.EVENTS, ctx, toEvent(event, handoff, name));
  const handler = createMcpHandler(() => buildServer(store, { name, canWrite, onChange }), { route: `/mcp/${slug}` });
  return handler(request, env, ctx);
}

async function sameSecret(given: string, expected: string): Promise<boolean> {
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function build(env: Env) {
  const origin = env.PUBLIC_URL.replace(/\/+$/, "");
  const resource = (slug: string) => `${origin}/mcp/${slug}`;
  const authorizationServer = new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: Object.keys(AGENTS).map(resource),
    scopesSupported: [...SCOPES],
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    // Keep connections alive while they are used: a sign-in lasts 90 days, and every token
    // refresh pushes that out another 90 days. Without this, every app had to reconnect each month.
    refreshTokenTTL: 90 * 86400,
    refreshTokenIdleTTL: 90 * 86400,
    // Remember why a sign-in step failed, for the auth_events log (never sent to the client).
    onError: ({ request, code, internal }) => {
      if (request) authErrors.set(request, `${code}: ${internal?.category ?? ""}/${internal?.reason ?? ""}`);
    },
  });
  const resources = Object.fromEntries(
    Object.keys(AGENTS).map((slug) => [
      slug,
      new OAuthResourceServer<Env, { owner: string }>({
        resourceMetadata: { resource: resource(slug), authorization_servers: [origin] },
        // Both scopes are advertised as required, so a connecting app asks for write at sign-in.
        // (With only mcp:read here, Claude asked for read alone and could never post.)
        requiredScopes: ["mcp:read", "mcp:write"],
        validateToken: (e) => (res, token) => authorizationServer.validateToken(res, token, e),
        handler: {
          fetch(request, e, ctx) {
            if (!ctx.auth.scope.includes("mcp:read")) return insufficientScope(ctx.auth, ["mcp:read"]);
            return serveMcp(request, e, ctx, slug, ctx.auth.scope.includes("mcp:write"));
          },
        },
      }),
    ]),
  );
  return { authorizationServer, resources };
}

let cached: { url: string; relay: ReturnType<typeof build> } | undefined;
const authErrors = new WeakMap<Request, string>();

/** Records sign-in traffic and failed connections (not routine tool calls) in auth_events. */
function recordEvent(env: Env, ctx: ExecutionContext, request: Request, status: number) {
  const url = new URL(request.url);
  if (url.pathname === "/" || (/^\/(mcp|events)\//.test(url.pathname) && status < 400)) return;
  const client = (url.searchParams.get("client_id") ?? "").slice(0, 200);
  const agent = (request.headers.get("User-Agent") ?? "").slice(0, 120);
  const detail = authErrors.get(request) ?? "";
  ctx.waitUntil(
    env.DB.prepare("INSERT INTO auth_events (at, method, path, status, client, agent, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
      .bind(new Date().toISOString(), request.method, url.pathname, status, client, agent, detail)
      .run()
      .catch(() => undefined),
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const response = await route(request, env, ctx);
    recordEvent(env, ctx, request, response.status);
    return response;
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (cached?.url !== env.PUBLIC_URL) cached = { url: env.PUBLIC_URL, relay: build(env) };
    const { authorizationServer, resources } = cached.relay;
    const url = new URL(request.url);

    // Push channel. Only the command-line agents' own tokens open it; the agent's name comes from
    // the path, so a token can only ever hear about its own inbox.
    const events = url.pathname.match(/^\/events\/([a-z]+)$/);
    if (events) {
      const slug = events[1];
      if (!(slug in CLI_TOKENS)) return new Response("Unknown agent.", { status: 404 });
      const expected = env[CLI_TOKENS[slug]] as string | undefined;
      const given = request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
      if (!expected || expected.length < 32 || !given || !(await sameSecret(given, expected))) {
        return new Response("Unauthorized.", { status: 401 });
      }
      if (!env.EVENTS) return new Response("Push channel not configured.", { status: 503 });
      const headers = new Headers(request.headers);
      headers.delete("Authorization");
      headers.set("X-Relay-Agent", AGENTS[slug]);
      const stub = env.EVENTS.get(env.EVENTS.idFromName("events"));
      return stub.fetch(new Request("https://relay-events/connect", { headers }));
    }

    const mcp = url.pathname.match(/^\/mcp\/([a-z]+)$/);
    if (mcp) {
      const slug = mcp[1];
      if (!(slug in AGENTS)) return new Response("Unknown assistant.", { status: 404 });
      // Command-line agents may present their own long-lived token instead of signing in.
      const expected = slug in CLI_TOKENS ? (env[CLI_TOKENS[slug]] as string | undefined) : undefined;
      const given = request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
      if (expected && expected.length >= 32 && given && (await sameSecret(given, expected))) {
        return serveMcp(request, env, ctx, slug, true);
      }
      return resources[slug].fetch(request, env, ctx);
    }
    // Protected-resource metadata for each assistant's address.
    const meta = url.pathname.match(/^\/\.well-known\/oauth-protected-resource\/mcp\/([a-z]+)$/);
    if (meta && meta[1] in AGENTS) return resources[meta[1]].fetch(request, env, ctx);

    if (url.pathname === "/authorize") return handleAuthorize(request, env, authorizationServer.getOAuthApi(env));
    if (url.pathname === "/callback") return handleCallback(request, env, authorizationServer.getOAuthApi(env));
    if (url.pathname === "/") {
      return new Response("Handoff Relay. Connect an assistant at /mcp/<name>.\n", {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return authorizationServer.fetch(request, env, ctx);
}
