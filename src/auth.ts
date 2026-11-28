// Sign-in for the Relay. The Relay is its own OAuth authorization server (so Claude, ChatGPT and the
// Gemini app can connect), and it lets exactly one person through: the GitHub login in ALLOWED_GITHUB_LOGIN.
import {
  AuthorizationError,
  authorizationErrorRedirect,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import type { Env } from "./index";

export const SCOPES = ["mcp:read", "mcp:write"];

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const page = (title: string, body: string) => `<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1f2328}
button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}code{background:#f3f4f6;padding:.1rem .3rem}</style>
<h1>${escape(title)}</h1>${body}`;

const html = (status: number, title: string, body: string, headers = new Headers()) => {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(page(title, body), { status, headers });
};

function consentPage(details: ConsentDescription, handle: string, resource: string, devSignin: boolean): string {
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const scopes = details.scope
    .filter((scope) => SCOPES.includes(scope))
    .map((scope) => `<label><input type="checkbox" name="scope" value="${escape(scope)}" checked> ${escape(scope)}</label>`)
    .join("<br>");
  return `<p>${origin} Access will be sent to <strong>${escape(details.redirectHost)}</strong>.</p>
<p>It will connect as <code>${escape(resource)}</code>. That address decides the name its handoffs are posted under.</p>
${details.redirectIsLoopback ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>" : ""}
${devSignin ? "<p><strong>Local test mode:</strong> GitHub sign-in is skipped on this machine.</p>" : "<p>After you allow this, you will sign in with GitHub.</p>"}
<form method="post"><input type="hidden" name="handle" value="${escape(handle)}">${scopes}
<p><button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button></p></form>`;
}

/** Local test mode: only when explicitly switched on AND the Relay is configured for a loopback address. */
export function devSigninEnabled(env: Env): boolean {
  const host = new URL(env.PUBLIC_URL).hostname;
  return env.DEV_SIGNIN === "1" && (host === "localhost" || host === "127.0.0.1" || host === "[::1]");
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function githubLogin(env: Env, code: string, verifier: string): Promise<string | null> {
  const token = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      code_verifier: verifier,
      redirect_uri: `${env.PUBLIC_URL}/callback`,
    }),
  }).then((r) => r.json() as Promise<{ access_token?: string }>);
  if (!token.access_token) return null;
  const user = await fetch("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${token.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "handoff-relay" },
  });
  if (!user.ok) return null;
  return ((await user.json()) as { login?: string }).login ?? null;
}

export async function handleAuthorize(req: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  try {
    if (req.method === "GET") {
      const request = await oauth.parseAuthRequest(req);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      const resource = [request.resource].flat().filter(Boolean).join(", ") || "the Relay";
      return html(200, `Allow ${details.clientName} to use the Relay?`,
        consentPage(details, consent.handle, resource, devSigninEnabled(env)), consent.headers);
    }
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

    const form = await req.formData();
    const handle = String(form.get("handle") ?? "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(req, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const scope = form.getAll("scope").map(String).filter((s) => SCOPES.includes(s));
    const approved = await oauth.approveConsent(req, handle, { scope });

    if (devSigninEnabled(env)) {
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: "local-dev",
        metadata: { via: "dev-signin" },
        scope,
        props: { owner: "local-dev" },
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }

    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      return html(503, "Sign-in is not set up", "<p>The Relay has no GitHub sign-in configured yet, so nobody can connect.</p>");
    }
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier, scope }, headers: approved.headers });
    const github = new URL("https://github.com/login/oauth/authorize");
    github.search = new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      redirect_uri: `${env.PUBLIC_URL}/callback`,
      scope: "read:user",
      state,
      code_challenge: await s256(verifier),
      code_challenge_method: "S256",
      allow_signup: "false",
    }).toString();
    headers.set("Location", github.toString());
    return new Response(null, { status: 302, headers });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return html(400, "This sign-in request is not valid", `<p>${escape(error.message)}</p>`);
    }
    throw error;
  }
}

export async function handleCallback(req: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  try {
    const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string; scope: string[] }>(req);
    const params = new URL(req.url).searchParams;
    const deny = () => {
      headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
      return new Response(null, { status: 302, headers });
    };
    const code = params.get("code");
    if (params.get("error") || !code) return deny();
    const login = await githubLogin(env, code, data.verifier);
    // The one rule that matters: only the owner's GitHub account (ALLOWED_GITHUB_LOGIN) gets a token.
    if (!login || login.toLowerCase() !== env.ALLOWED_GITHUB_LOGIN.toLowerCase()) return deny();
    const { redirectTo } = await oauth.completeAuthorization({
      request: original,
      userId: `github-${login.toLowerCase()}`,
      metadata: { via: "github" },
      scope: data.scope,
      props: { owner: login },
    });
    headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return html(400, "This sign-in could not be completed", `<p>${escape(error.message)}</p>`);
    }
    throw error;
  }
}
