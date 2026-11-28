// Push channel: tells a connected command-line agent the moment a handoff addressed to it changes,
// so the Mac does not have to wait for the 10-minute poll.
//
// One Durable Object holds every open WebSocket, tagged with the agent's name. Sockets use the
// hibernation API, so an idle connection costs nothing while it waits. Events carry only the ID,
// who it is to and from, and the new status: never the title or text. The receiver reads the
// item itself through the normal MCP tools, so nothing here bypasses the Relay's own rules.
import { DurableObject } from "cloudflare:workers";
import type { Handoff, Name } from "./store";

export interface RelayEvent {
  event: string;
  id: string;
  to: string;
  from: string;
  status: string;
  needs_owner: boolean;
  hops: number;
  by: Name;
  at: string;
}

export function toEvent(event: string, handoff: Handoff, by: Name): RelayEvent {
  return {
    event,
    id: handoff.id,
    to: handoff.to,
    from: handoff.from,
    status: handoff.status,
    needs_owner: handoff.needs_owner,
    hops: handoff.hops,
    by,
    at: new Date().toISOString(),
  };
}

const PING = '{"type":"ping"}';
const PONG = '{"type":"pong"}';

export class RelayEvents extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    // Answered by the runtime without waking the object, so keep-alives stay free.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/connect") {
      const agent = request.headers.get("X-Relay-Agent");
      if (!agent || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected a WebSocket upgrade.", { status: 426 });
      }
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server, [agent]);
      server.send(JSON.stringify({ type: "hello", agent, at: new Date().toISOString() }));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/notify" && request.method === "POST") {
      const event = (await request.json()) as RelayEvent;
      const message = JSON.stringify({ type: "event", ...event });
      let delivered = 0;
      for (const socket of this.ctx.getWebSockets(event.to)) {
        try {
          socket.send(message);
          delivered++;
        } catch {
          // A socket that is already closing; the client reconnects on its own.
        }
      }
      return Response.json({ delivered });
    }
    return new Response("Not found.", { status: 404 });
  }

  async webSocketMessage(): Promise<void> {
    // Clients only send pings, which the auto-response handles. Anything else is ignored.
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string): Promise<void> {
    try {
      socket.close(code === 1005 ? 1000 : code, reason);
    } catch {}
  }
}

/** Sends an event to the push channel. Never throws: a failed push must not fail the tool call. */
export function publish(ns: DurableObjectNamespace | undefined, ctx: ExecutionContext, event: RelayEvent): void {
  if (!ns) return;
  const stub = ns.get(ns.idFromName("events"));
  ctx.waitUntil(
    stub
      .fetch("https://relay-events/notify", { method: "POST", body: JSON.stringify(event) })
      .then(() => undefined)
      .catch(() => undefined),
  );
}
