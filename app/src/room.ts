/**
 * `Room` — one multiplayer room, as a Durable Object.
 *
 * A room owns its players' WebSockets and all game state. One DO instance per
 * room id (`env.ROOMS.idFromName(room)`), so two rooms never share state and an
 * idle room costs nothing (see HIBERNATION below).
 *
 * This file is the TRUSTED half of the game: it speaks the wire protocol, owns
 * the sockets, and persists state. It calls `./logic.js` — the game-specific
 * half, six pure functions — for every game decision. Editing a game means
 * editing `logic.js`; you should rarely need to touch this file.
 *
 * ── WIRE PROTOCOL (unchanged from the previous games engine) ─────────────
 *   in:  {type:"join", playerId} | {type:"action", action} | {type:"reset"}
 *   out: {type:"state", status, seats, you, connected, view, result, meta}
 *        {type:"error", error}
 *
 * ── logic.js CONTRACT (pure functions over JSON state) ───────────────────
 *   meta {game, minPlayers, maxPlayers}
 *   setup(players) · validateAction(state, playerId, action)
 *   applyAction(state, playerId, action) · isGameOver(state)
 *   viewFor(state, playerId)
 *   runAutonomousDelegations(state, phase) — server-only deterministic agent cycle
 *
 * ── HIBERNATION ─────────────────────────────────────────────────────────
 * Sockets are accepted with `ctx.acceptWebSocket`, so a room with no traffic is
 * evicted from memory while its connections STAY OPEN, and is revived on the
 * next message. An idle room therefore bills no duration. Two consequences:
 *   * never keep game state in instance fields — it will not survive eviction.
 *     Everything lives in `ctx.storage` (SQLite-backed, per room).
 *   * a connection's identity rides on the socket itself
 *     (`serializeAttachment`), because an in-memory map does not survive.
 */

import { DurableObject } from "cloudflare:workers";

import type { Env } from "./env";
import * as logic from "./logic.js";
import { parseClientMessage } from "./protocol";

/** Server-authoritative room state. Persisted; `view` is derived per player. */
interface ActionReceipt {
  fingerprint: string;
  createdAt: number;
}

interface Game {
  /** Bounded, persisted action receipts keyed by playerId + actionId. */
  actionReceipts?: Record<string, ActionReceipt>;
  /** waiting = not enough players yet · playing · over */
  status: "waiting" | "playing" | "over";
  /** playerIds in join order; the first `maxPlayers` get seats, the rest spectate. */
  seats: string[];
  /** Whatever `logic.setup()` returned, advanced by `logic.applyAction()`. */
  state: unknown;
  /** Whatever `logic.isGameOver()` returned once it ended. */
  result: unknown;
}

/** connId -> playerId. Persisted: the sockets outlive this object's memory. */
type Conns = Record<string, string>;

/** One outbound message. `to` is a connId, a list of them, or "*" for everyone. */
interface Out {
  to: string | string[];
  data: unknown;
}

/** What a handler may return: messages, or messages plus an alarm request. */
type Dispatchable = Out[] | { out?: Out[]; wakeIn?: number | null } | void;

/**
 * A brand-new room state.
 *
 * This MUST be a factory, never a shared constant: Durable Object instances of
 * the same class share one isolate, so a module-level `{...DEFAULT}` spread would
 * hand every room the SAME `seats` array (a spread is shallow) and one room's
 * `seats.push()` would leak into every other room that had not saved yet.
 */
export function freshGame(): Game {
  return { status: "waiting", seats: [], state: null, result: null };
}

/**
 * The meta the room can actually rely on.
 *
 * Seating consults `minPlayers`/`maxPlayers` on every join, and `undefined`
 * there fails silently in the worst way: `seats.length < undefined` is false, so
 * NOBODY is ever seated and the room waits forever. That makes trusting the
 * declared shape a bad bet.
 *
 * Games carried over from the previous engine were written against a looser
 * contract — many name the game with `name` (or `title`) rather than `game`, and
 * a few carry `players: [min, max]` instead of the two fields. They ran fine
 * there, so normalise once here rather than refusing to run them.
 */
export function resolveMeta(
  raw: unknown,
): { game: string; minPlayers: number; maxPlayers: number } {
  const meta = (raw ?? {}) as Record<string, unknown>;
  const players = Array.isArray(meta.players) ? (meta.players as unknown[]) : [];
  const seats = (value: unknown, fallback: number): number =>
    Number.isInteger(value) && (value as number) >= 1 ? (value as number) : fallback;

  const minPlayers = seats(meta.minPlayers, seats(players[0], 1));
  const maxPlayers = seats(meta.maxPlayers, seats(players[1], minPlayers));
  const named = [meta.game, meta.name, meta.title].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  return {
    game: named ?? "Game",
    minPlayers,
    // A declared max below the min would wedge the room the same way.
    maxPlayers: Math.max(minPlayers, maxPlayers),
  };
}

const META = resolveMeta(logic.meta);

const hasHumanPhaseController = (state: unknown): boolean =>
  Object.values(((state as Record<string, unknown>)?.participants ?? {}) as Record<string, { role?: string }>).some(
    (p) => p.role === "Президент" || p.role === "Премьер-министр",
  );

/** In solo/non-leadership rooms the system may advance only after human-required work is done. */
const autonomousPhaseReady = (state: unknown): boolean => {
  const s = state as Record<string, any>;
  const year = String(s.year);
  const participants = Object.entries((s.participants ?? {}) as Record<string, { country: string; role: string; name: string }>);
  if (s.phase === "budget") return participants.every(([, p]) => Boolean(s.allocations?.[year]?.[p.country]));
  if (s.phase === "planning") return participants.every(([id]) => (s.quizHistory?.[id] ?? []).length > 0);
  if (s.phase === "action") return participants.every(([, p]) => (s.actions ?? []).some((a: any) =>
    a.year === s.year && a.country === p.country && a.actor === p.name && ["Дипломатия", "Личное действие", "Национальный вызов", "Инициатива"].includes(a.type)));
  if (s.phase === "summit") return participants.filter(([, p]) => p.role === "Президент").every(([, p]) => Boolean(s.speeches?.[year]?.[p.country]));
  return false;
};

/**
 * Keepalive. Idle WebSockets get dropped by intermediaries after a few minutes;
 * the runtime answers these ping frames WITHOUT waking the room, so a quiet room
 * stays connected and still costs nothing. (The previous engine lacked this,
 * which is why long-idle games silently lost their sockets.)
 */
const PING = "__ping";
const PONG = "__pong";
const ACTION_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ACTION_RECEIPTS = 2048;

export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Registered on every construction (cheap, idempotent) rather than on first
    // connect, so a room revived from hibernation keeps answering pings.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  // ── persistence ────────────────────────────────────────────────────────

  private async load(): Promise<{ game: Game; conns: Conns }> {
    const [game, conns] = await Promise.all([
      this.ctx.storage.get<Game>("game"),
      this.ctx.storage.get<Conns>("conns"),
    ]);
    return { game: game ?? freshGame(), conns: conns ?? {} };
  }

  private async save(game: Game, conns: Conns): Promise<void> {
    await this.ctx.storage.put({ game, conns });
  }

  // ── protocol helpers ───────────────────────────────────────────────────

  /** Everyone's view of the room. Each player sees only `viewFor(state, them)`. */
  private broadcast(game: Game, conns: Conns): Out[] {
    const connected = Object.keys(conns).length;
    return Object.entries(conns).map(([connId, playerId]) => ({
      to: connId,
      data: {
        type: "state",
        status: game.status,
        seats: game.seats,
        you: playerId,
        connected,
        view: game.state ? logic.viewFor(game.state, playerId) : null,
        result: game.result,
        meta: META,
      },
    }));
  }

  private error(connId: string, error: string, actionId?: string): Out[] {
    return [{
      to: connId,
      data: { type: "error", error, ...(actionId ? { actionId } : {}) },
    }];
  }

  private acknowledge(connId: string, actionId?: string): Out[] {
    return actionId
      ? [{ to: connId, data: { type: "action_ack", actionId } }]
      : [];
  }

  /** Persist a bounded deduplication receipt in the same room record as game state. */
  private rememberAction(game: Game, playerId: string, actionId: string, action: unknown): void {
    const now = Date.now();
    const receipts = game.actionReceipts ?? {};
    for (const [key, receipt] of Object.entries(receipts)) {
      if (!receipt || now - receipt.createdAt > ACTION_RECEIPT_TTL_MS) delete receipts[key];
    }
    const key = JSON.stringify([playerId, actionId]);
    receipts[key] = { fingerprint: JSON.stringify(action), createdAt: now };
    const oldestFirst = Object.entries(receipts).sort((a, b) => a[1].createdAt - b[1].createdAt);
    while (oldestFirst.length > MAX_ACTION_RECEIPTS) {
      const oldest = oldestFirst.shift();
      if (oldest) delete receipts[oldest[0]];
    }
    game.actionReceipts = receipts;
  }

  // ── connection lifecycle ───────────────────────────────────────────────

  /**
   * The only entry point: a WebSocket upgrade routed here by the Worker
   * (`/ws/<room>`). Anything else is a routing bug in the Worker, not a client
   * error, so it fails loudly rather than quietly serving something.
   */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected a websocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const server = pair[1]!;
    // Hibernatable accept (NOT server.accept()): the room may be evicted while
    // this socket stays open.
    this.ctx.acceptWebSocket(server);
    const connId = crypto.randomUUID().slice(0, 8);
    // The connId must survive eviction — the socket carries it.
    server.serializeAttachment({ connId });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private connIdOf(ws: WebSocket): string | undefined {
    const att = ws.deserializeAttachment() as { connId?: string } | null;
    return att?.connId;
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const connId = this.connIdOf(ws);
    if (!connId) return;
    try {
      // Serialize every state-changing frame across storage reads, validation,
      // mutation and persistence. Without this critical section two concurrent
      // messages can both validate against the same stale snapshot and last-write
      // wins can silently drop a role claim or game action.
      await this.ctx.blockConcurrencyWhile(async () => {
        await this.dispatch(await this.onMessage(connId, raw));
      });
    } catch (err) {
      // A throw here is almost always a bug in logic.js. Tell that one client
      // instead of killing the room for everybody. The reason stays server-side:
      // it can carry internals, and the client can't act on it anyway.
      console.error("room message failed:", err instanceof Error ? err.stack : String(err));
      try {
        ws.send(JSON.stringify({ type: "error", error: "server error" }));
      } catch {
        /* socket already gone */
      }
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    const connId = this.connIdOf(ws);
    if (!connId) return;
    await this.ctx.blockConcurrencyWhile(async () => {
      const { game, conns } = await this.load();
      if (conns[connId] === undefined) return;
      delete conns[connId];
      await this.save(game, conns);
      // Tell the remaining players the room got smaller.
      await this.dispatch(this.broadcast(game, conns));
    });
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /**
   * Timer tick, requested by a handler returning `wakeIn`. The turn-based kernel
   * never schedules one; real-time games (countdowns, tick loops) do.
   */
  override async alarm(): Promise<void> {
    try {
      await this.ctx.blockConcurrencyWhile(async () => {
        await this.dispatch(await this.onWake());
      });
    } catch (err) {
      console.error("room alarm failed:", err instanceof Error ? err.stack : String(err));
    }
  }

  // ── game semantics (the previous engine's kernel, behaviour preserved) ──

  private async onMessage(connId: string, raw: string | ArrayBuffer): Promise<Dispatchable> {
    // Untrusted frame: validated before anything reads it (see ./protocol).
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) return this.error(connId, parsed.error);
    const msg = parsed.msg;

    const { game, conns } = await this.load();

    // A client introduces itself before it may act. Re-joining with the same
    // playerId reclaims that seat (a reconnect after a dropped socket).
    if (msg.type === "join") {
      if (game.state && !(game.state as Record<string, unknown>).inviteExpiresAt) (game.state as Record<string, unknown>).inviteExpiresAt = Date.now() + 24 * 60 * 60 * 1000;
      if (game.state && Date.now() > Number((game.state as Record<string, unknown>).inviteExpiresAt ?? 0)) return this.error(connId, "Срок действия игрового кода истёк. Создайте новую комнату.");
      if (game.state && (game.state as Record<string, unknown>).phase === "summit" && !(game.state as Record<string, unknown>).summitEndsAt) {
        (game.state as Record<string, unknown>).summitEndsAt = Date.now() + 10 * 60 * 1000;
        await this.ctx.storage.setAlarm(Date.now() + 10 * 60 * 1000);
      }
      // A reconnect reclaims the existing identity, not an extra concurrent
      // connection. Remove stale connection ids first; their later close events
      // are harmless because the mapping is already gone.
      for (const [oldConnId, oldPlayerId] of Object.entries(conns)) {
        if (oldPlayerId !== msg.playerId || oldConnId === connId) continue;
        delete conns[oldConnId];
        const stale = this.ctx.getWebSockets().find((candidate) => this.connIdOf(candidate) === oldConnId);
        try { stale?.close(1000, "Reconnected on a newer socket"); } catch { /* already closed */ }
      }
      conns[connId] = msg.playerId;
      if (!game.seats.includes(msg.playerId) && game.seats.length < META.maxPlayers) {
        game.seats.push(msg.playerId);
      }
      // Explicit lobby start: joining the room never launches the simulation.
      await this.save(game, conns);
      return this.broadcast(game, conns);
    }

    const playerId = conns[connId];
    if (!playerId) return this.error(connId, "join first");

    if (msg.type === "action") {
      const actionId = msg.actionId;
      if (actionId) {
        const key = JSON.stringify([playerId, actionId]);
        const receipt = game.actionReceipts?.[key];
        if (receipt && Date.now() - receipt.createdAt <= ACTION_RECEIPT_TTL_MS) {
          if (receipt.fingerprint !== JSON.stringify(msg.action)) {
            return this.error(connId, "actionId already used with a different payload", actionId);
          }
          // The first request already committed. Return current authoritative state
          // without applying the action a second time.
          return [...this.broadcast(game, conns), ...this.acknowledge(connId, actionId)];
        }
      }
      if ((msg.action as Record<string, unknown> | undefined)?.type === "lobby_start") {
        if (game.status !== "waiting" || game.seats[0] !== playerId) return this.error(connId, "Начать игру может создатель комнаты из комнаты ожидания.", actionId);
        if (!game.state || !Object.keys((game.state as Record<string, unknown>).participants as Record<string, unknown> || {}).length) return this.error(connId, "Сначала выберите страну и должность.", actionId);
        game.state = logic.applyAction(game.state, playerId, { type: "fill_bots" });
        game.state = logic.runAutonomousDelegations(game.state, "budget");
        delete (game.state as Record<string, unknown>).lobbyEndsAt;
        (game.state as Record<string, unknown>).inviteExpiresAt = Date.now() + 24 * 60 * 60 * 1000;
        game.status = "playing";
        const autoPilot = !hasHumanPhaseController(game.state);
        if (autoPilot) (game.state as Record<string, unknown>).autoPhaseAt = Date.now() + 20_000;
        if (actionId) this.rememberAction(game, playerId, actionId, msg.action);
        await this.save(game, conns);
        return { out: [...this.broadcast(game, conns), ...this.acknowledge(connId, actionId)], wakeIn: autoPilot ? 20_000 : null };
      }
      if (game.status === "waiting" && (msg.action as Record<string, unknown> | undefined)?.type === "claim_role") {
        if (!game.seats.includes(playerId)) return this.error(connId, "spectators cannot claim a role", actionId);
        if (!game.state) game.state = logic.setup(game.seats);
        const verdict = logic.validateAction(game.state, playerId, msg.action);
        if (!verdict.ok) return this.error(connId, verdict.error ?? "invalid role selection", actionId);
        game.state = logic.applyAction(game.state, playerId, msg.action);
        const lobbyState = game.state as Record<string, unknown>;
        delete lobbyState.lobbyEndsAt;
        if (actionId) this.rememberAction(game, playerId, actionId, msg.action);
        await this.save(game, conns);
        return [...this.broadcast(game, conns), ...this.acknowledge(connId, actionId)];
      }
      if (game.state && Date.now() > Number((game.state as Record<string, unknown>).inviteExpiresAt ?? 0)) return this.error(connId, "Срок действия игрового кода истёк. Создайте новую комнату.", actionId);
      if (game.status !== "playing") return this.error(connId, "game is not in progress", actionId);
      if (!game.seats.includes(playerId)) return this.error(connId, "spectators cannot act", actionId);
      // logic.js is the authority on whether an action is legal, and it is
      // consulted BEFORE any state is written.
      const verdict = logic.validateAction(game.state, playerId, msg.action);
      if (!verdict.ok) return this.error(connId, verdict.error ?? "invalid action", actionId);
      const previousPhase = (game.state as Record<string, unknown>).phase;
      game.state = logic.applyAction(game.state, playerId, msg.action);
      let nextState = game.state as Record<string, unknown>;
      if ((msg.action as Record<string, unknown>)?.type === "advance_phase" && nextState.phase !== previousPhase && nextState.phase !== "results") {
        game.state = logic.runAutonomousDelegations(game.state, String(nextState.phase));
        nextState = game.state as Record<string, unknown>;
      }
      let wakeIn: number | null | undefined;
      const autoPilot = !hasHumanPhaseController(nextState);
      if (autoPilot && nextState.phase !== "results") {
        nextState.autoPhaseAt = Date.now() + 20_000;
        nextState.summitEndsAt = null;
        wakeIn = 20_000;
      } else {
        delete nextState.autoPhaseAt;
        if (previousPhase !== "summit" && nextState.phase === "summit") {
          nextState.summitEndsAt = Date.now() + 10 * 60 * 1000;
          wakeIn = 10 * 60 * 1000;
        } else if (previousPhase === "summit" && nextState.phase !== "summit") {
          nextState.summitEndsAt = null;
          wakeIn = null;
        } else if (nextState.phase === "summit" && typeof nextState.summitEndsAt === "number") {
          wakeIn = Math.max(1, nextState.summitEndsAt - Date.now());
        }
      }
      const end = logic.isGameOver(game.state);
      if (end.over) {
        game.status = "over";
        game.result = end;
      }
      if (actionId) this.rememberAction(game, playerId, actionId, msg.action);
      await this.save(game, conns);
      return wakeIn === undefined
        ? [...this.broadcast(game, conns), ...this.acknowledge(connId, actionId)]
        : { out: [...this.broadcast(game, conns), ...this.acknowledge(connId, actionId)], wakeIn };
    }

    // msg.type === "reset" — only the room creator may restart a campaign.
    if (!game.seats.includes(playerId)) return this.error(connId, "spectators cannot reset");
    if (game.seats[0] !== playerId) return this.error(connId, "Перезапустить комнату может только её создатель.");
    // Big Diplomacy resets to a fresh role-selection lobby, not a "playing"
    // state with an empty participant map (which would strand everyone).
    game.state = logic.setup(game.seats);
    game.status = "waiting";
    game.result = null;
    await this.ctx.storage.deleteAlarm();
    await this.save(game, conns);
    return this.broadcast(game, conns);
  }

  /** Turn-based games schedule no timers; override for real-time loops. */
  private async onWake(): Promise<Dispatchable> {
    const { game, conns } = await this.load();
    if (game.status === "waiting" && game.state) {
      // Waiting is intentionally indefinite during testing; host starts instantly.
      // No alarm, countdown, or surprise launch while participants are choosing.
      return { wakeIn: null };
    }
    if (game.status !== "playing" || !game.state) return { wakeIn: null };
    const state = game.state as Record<string, unknown>;
    if (!hasHumanPhaseController(game.state)) {
      const deadline = Number(state.autoPhaseAt || 0);
      if (deadline > Date.now()) return { wakeIn: deadline - Date.now() };
      if (!autonomousPhaseReady(game.state)) {
        state.autoPhaseAt = Date.now() + 15_000;
        await this.save(game, conns);
        return { out: this.broadcast(game, conns), wakeIn: 15_000 };
      }
      game.state = logic.applyAction(game.state, "__system__", { type: "advance_phase" });
      let advanced = game.state as Record<string, unknown>;
      if (advanced.phase !== "results") {
        advanced.autoPhaseAt = Date.now() + 20_000;
        advanced.summitEndsAt = null;
        game.state = logic.runAutonomousDelegations(game.state, String(advanced.phase));
        advanced = game.state as Record<string, unknown>;
      } else {
        delete advanced.autoPhaseAt;
        game.status = "over";
        game.result = logic.isGameOver(game.state);
      }
      const ended = logic.isGameOver(game.state);
      if (ended.over) { game.status = "over"; game.result = ended; }
      await this.save(game, conns);
      return { out: this.broadcast(game, conns), wakeIn: game.status === "playing" ? 20_000 : null };
    }
    if (state.phase !== "summit" || typeof state.summitEndsAt !== "number") return { wakeIn: null };
    const remaining = state.summitEndsAt - Date.now();
    if (remaining > 0) return { wakeIn: remaining };
    game.state = logic.applyAction(game.state, "__system__", { type: "summit_timeout" });
    if ((game.state as Record<string, unknown>).phase === "budget") game.state = logic.runAutonomousDelegations(game.state, "budget");
    state.summitEndsAt = null;
    const end = logic.isGameOver(game.state);
    if (end.over) {
      game.status = "over";
      game.result = end;
    }
    await this.save(game, conns);
    return { out: this.broadcast(game, conns), wakeIn: null };
  }

  // ── fan-out ────────────────────────────────────────────────────────────

  /**
   * Send a handler's messages to their target sockets and apply any `wakeIn`.
   * Sockets are matched by the connId on their attachment, because after
   * hibernation `ctx.getWebSockets()` is the only handle we have on them.
   */
  private async dispatch(res: Dispatchable): Promise<void> {
    if (!res) return;
    const msgs = Array.isArray(res) ? res : (res.out ?? []);
    const wakeIn = Array.isArray(res) ? undefined : res.wakeIn;

    if (msgs.length) {
      const sockets = this.ctx.getWebSockets();
      const byId = new Map<string, WebSocket>();
      for (const s of sockets) {
        const id = this.connIdOf(s);
        if (id) byId.set(id, s);
      }
      for (const m of msgs) {
        if (!m) continue;
        const data = typeof m.data === "string" ? m.data : JSON.stringify(m.data);
        const targets =
          m.to === "*"
            ? sockets
            : Array.isArray(m.to)
              ? m.to.map((id) => byId.get(id)).filter((s): s is WebSocket => Boolean(s))
              : [byId.get(m.to)].filter((s): s is WebSocket => Boolean(s));
        for (const t of targets) {
          try {
            t.send(data);
          } catch {
            /* socket closed mid-fan-out; its close handler will clean up */
          }
        }
      }
    }

    // null cancels a pending tick; a number (re)schedules one.
    if (wakeIn === null) await this.ctx.storage.deleteAlarm();
    else if (typeof wakeIn === "number") await this.ctx.storage.setAlarm(Date.now() + wakeIn);
  }
}
