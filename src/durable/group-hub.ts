import { DurableObject } from "cloudflare:workers";

/**
 * One instance per group. Holds the dashboard WebSockets of that group using the hibernation API,
 * so idle sockets cost no duration. The Worker has already checked auth and membership before
 * forwarding the upgrade here; this object never reads D1.
 */
export class GroupHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered by the runtime without waking the object.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  override async fetch(req: Request): Promise<Response> {
    const userId = req.headers.get("x-user-id");
    if (req.headers.get("upgrade") !== "websocket" || !userId) return new Response("Expected WebSocket", { status: 426 });
    const { 0: client, 1: server } = new WebSocketPair();
    // Tag with the user id so kick() can close one user's sockets when access is revoked.
    this.ctx.acceptWebSocket(server, [`u:${userId}`]);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** RPC from the Worker. */
  async broadcast(payload: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        // Socket already closing; the runtime will clean it up.
      }
    }
  }

  /** RPC from the Worker: closes every socket of a user (removed from group or deactivated). */
  async kick(userId: number): Promise<void> {
    for (const ws of this.ctx.getWebSockets(`u:${userId}`)) ws.close(4403, "Access revoked");
  }

  /** RPC from the Worker: closes every socket (group deleted). */
  async kickAll(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) ws.close(4404, "Group deleted");
  }

  // Dashboard clients only listen; anything else they send is ignored.
  override async webSocketMessage(): Promise<void> {}

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, "closed");
    } catch {
      // Already closed (auto-reply to close frames is on for newer compatibility dates).
    }
  }
}

export function hub(env: Env, groupId: number) {
  return env.GROUP_HUB.getByName(`group:${groupId}`);
}

export function broadcast(env: Env, groupId: number, event: unknown): Promise<void> {
  return hub(env, groupId).broadcast(JSON.stringify(event));
}
