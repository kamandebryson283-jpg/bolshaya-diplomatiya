/**
 * Room behaviour, exercised through real WebSockets in workerd.
 *
 * These tests are the safety net for the whole games migration: every existing
 * game speaks the wire protocol asserted here, so a regression in this file is a
 * regression in every migrated game. They deliberately drive the PUBLIC surface
 * (connect, send frames, read frames) rather than poking at internals.
 */

import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/** Open a socket to a room and collect frames as they arrive. */
async function open(room = "main") {
  const res = await SELF.fetch(`https://game.test/ws/${room}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) throw new Error("no webSocket on the upgrade response");
  ws.accept();

  const frames: unknown[] = [];
  ws.addEventListener("message", (event: MessageEvent) => {
    const data = typeof event.data === "string" ? event.data : "";
    // Keepalive auto-responses are not protocol traffic.
    if (data === "__pong") return;
    try {
      frames.push(JSON.parse(data));
    } catch {
      frames.push(data);
    }
  });

  /** Wait for the next frame matching `pred` (frames can arrive out of step). */
  const next = async (pred: (f: any) => boolean, label: string) => {
    for (let i = 0; i < 100; i++) {
      const hit = frames.find(pred);
      if (hit) return hit as any;
      await scheduler.wait(10);
    }
    throw new Error(`timed out waiting for ${label}; got ${JSON.stringify(frames)}`);
  };

  return {
    ws,
    frames,
    next,
    send: (msg: unknown) => ws.send(JSON.stringify(msg)),
    state: () => next((f) => f?.type === "state", "a state frame"),
    error: () => next((f) => f?.type === "error", "an error frame"),
  };
}

/**
 * A fresh room name per call. Durable Object state persists across tests in the
 * pool, so reusing a literal name would inherit the previous test's seats and
 * make the suite order-dependent.
 */
let seq = 0;
function uniq(label: string): string {
  seq += 1;
  return `${label}-${seq}-${crypto.randomUUID().slice(0, 6)}`;
}

describe("routing", () => {
  it("rejects a non-upgrade request to /ws instead of waking a room", async () => {
    const res = await SELF.fetch("https://game.test/ws");
    expect(res.status).toBe(426);
  });

  it("rejects a room name that isn't a short safe label", async () => {
    const res = await SELF.fetch("https://game.test/ws/../../etc/passwd", {
      headers: { Upgrade: "websocket" },
    });
    // Either the URL normalises away or the guard rejects it — never a 101.
    expect(res.status).not.toBe(101);
  });

  it("404s a non-asset, non-ws path for a non-HTML request", async () => {
    const res = await SELF.fetch("https://game.test/api/nope");
    expect(res.status).toBe(404);
  });
});

describe("joining", () => {
  it("keeps the lobby waiting until its host explicitly launches", async () => {
    const room = uniq("manual-start");
    const a = await open(room), b = await open(room);
    a.send({ type: "join", playerId: "alice" });
    const waiting = await a.state();
    expect(waiting.status).toBe("waiting"); expect(waiting.seats).toEqual(["alice"]);
    expect(waiting.view).toBeNull(); expect(waiting.meta.game).toContain("Большая Дипломатия");
    b.send({ type: "join", playerId: "bob" });
    const two = await a.next(f => f?.type === "state" && f.connected === 2, "two connected participants");
    expect(two.status).toBe("waiting"); expect(two.seats).toEqual(["alice","bob"]);
    a.send({type:"action",action:{type:"claim_role",country:"ZA",role:"Президент",name:"Alice"}});
    await a.next(f=>f?.type==="state"&&f.view?.participants?.alice,"alice claims role");
    b.send({type:"action",action:{type:"claim_role",country:"RU",role:"Президент",name:"Bob"}});
    await a.next(f=>f?.type==="state"&&f.view?.participants?.bob,"bob claims role");
    a.send({type:"action",action:{type:"lobby_start"}});
    const playing=await b.next(f=>f?.type==="state"&&f.status==="playing","host launch");
    expect(playing.seats).toEqual(["alice","bob"]);expect(playing.connected).toBe(2);
    expect(playing.view.humanCount).toBe(2);expect(playing.view.botCount).toBe(98);
    a.ws.close();b.ws.close();
  });

  it("shares role selections and player-safe game view across sockets", async () => {
    const room=uniq("shared-view"),a=await open(room),b=await open(room);
    a.send({type:"join",playerId:"alice"});await a.state();b.send({type:"join",playerId:"bob"});await b.state();
    a.send({type:"action",action:{type:"claim_role",country:"ZA",role:"Президент",name:"Alice"}});
    await b.next(f=>f?.type==="state"&&f.view?.participants?.alice,"Alice role reaches Bob");
    b.send({type:"action",action:{type:"claim_role",country:"RU",role:"Президент",name:"Bob"}});
    const shared=await a.next(f=>f?.type==="state"&&f.view?.participants?.bob,"Bob role reaches Alice");
    expect(shared.view.participants.alice.country).toBe("ZA");expect(shared.view.participants.bob.country).toBe("RU");
    a.send({type:"action",action:{type:"lobby_start"}});
    await a.next(f=>f?.type==="state"&&f.status==="playing","started");
    const bPlaying=await b.next(f=>f?.type==="state"&&f.status==="playing","same started state");
    expect(bPlaying.view.humanCount).toBe(2);expect(bPlaying.view.you).toBeTruthy();
    a.ws.close();b.ws.close();
  });

  it("refuses to act before joining", async () => {
    const a=await open(uniq("no-join"));a.send({type:"action",action:{type:"team_message",message:"hello"}});
    expect((await a.error()).error).toBe("join first");a.ws.close();
  });
});

describe("playing", () => {
  async function seated(room:string){
    const a=await open(room),b=await open(room);a.send({type:"join",playerId:"alice"});await a.state();b.send({type:"join",playerId:"bob"});await b.state();
    a.send({type:"action",action:{type:"claim_role",country:"ZA",role:"Президент",name:"Alice"}});await a.next(f=>f?.type==="state"&&f.view?.participants?.alice,"Alice role");
    b.send({type:"action",action:{type:"claim_role",country:"RU",role:"Президент",name:"Bob"}});await b.next(f=>f?.type==="state"&&f.view?.participants?.bob,"Bob role");
    a.send({type:"action",action:{type:"lobby_start"}});await a.next(f=>f?.type==="state"&&f.status==="playing","playing");await b.next(f=>f?.type==="state"&&f.status==="playing","playing");a.frames.length=0;b.frames.length=0;return{x:a,o:b};
  }
  it("applies a legal team message and broadcasts it to both delegations",async()=>{
    const{x,o}=await seated(uniq("team-chat"));x.send({type:"action",action:{type:"team_message",message:"Согласуем бюджетные приоритеты между делегациями."}});
    const fromX=await x.next(f=>f?.type==="state"&&f.view?.teamMessages?.ZA?.length,"message to sender"),fromO=await o.next(f=>f?.type==="state"&&f.view?.teamMessages?.ZA?.length,"message to peer");
    expect(fromX.view.teamMessages.ZA.some((m:any)=>m.message==="Согласуем бюджетные приоритеты между делегациями.")).toBe(true);expect(fromO.view.teamMessages.ZA.some((m:any)=>m.author==="Alice"&&m.message==="Согласуем бюджетные приоритеты между делегациями.")).toBe(true);x.ws.close();o.ws.close();
  });
  it("rejects malformed/unknown game actions without corrupting shared state",async()=>{
    const{x,o}=await seated(uniq("invalid-action"));x.frames.length=0;o.frames.length=0;o.send({type:"action",action:{type:"not_a_real_action"}});expect((await o.error()).error).toContain("Неизвестное действие");
    x.frames.length=0;o.frames.length=0;const unique="valid state remains after rejected frame";x.send({type:"action",action:{type:"team_message",message:unique}});const valid=await o.next(f=>f?.type==="state"&&f.view?.teamMessages?.ZA?.some((m:any)=>m.message===unique),"valid action after rejection");expect(valid.view.teamMessages.ZA.some((m:any)=>m.message===unique)).toBe(true);x.ws.close();o.ws.close();
  });
  it("allows only the room host to reset and returns everyone to role selection",async()=>{
    const{x,o}=await seated(uniq("reset-lobby"));o.send({type:"reset"});expect((await o.error()).error).toContain("создатель");
    x.send({type:"reset"});const fresh=await x.next(f=>f?.type==="state"&&f.status==="waiting"&&f.view?.humanCount===0,"fresh waiting state");expect(fresh.view.participants).toEqual({});expect(fresh.seats).toEqual(["alice","bob"]);x.ws.close();o.ws.close();
  });
});

describe("isolation and persistence", () => {
  it("keeps two rooms completely separate", async () => {
    const r_room_one = uniq("room-one");
    const r_room_two = uniq("room-two");
    const one = await open(r_room_one);
    const two = await open(r_room_two);
    one.send({ type: "join", playerId: "alice" });
    two.send({ type: "join", playerId: "bob" });

    const s1 = await one.state();
    const s2 = await two.state();
    // Each room saw only its own player.
    expect(s1.seats).toEqual(["alice"]);
    expect(s2.seats).toEqual(["bob"]);
    expect(s1.connected).toBe(1);
    expect(s2.connected).toBe(1);

    one.ws.close();
    two.ws.close();
  });

  it("survives a reconnect: role and room state persist without duplicate seat", async () => {
    const room=uniq("persist");const first=await open(room),other=await open(room);
    first.send({type:"join",playerId:"alice"});await first.state();other.send({type:"join",playerId:"bob"});await other.state();
    first.send({type:"action",action:{type:"claim_role",country:"ZA",role:"Президент",name:"Alice"}});await first.next(f=>f?.type==="state"&&f.view?.participants?.alice,"Alice claims");
    other.send({type:"action",action:{type:"claim_role",country:"RU",role:"Президент",name:"Bob"}});await first.next(f=>f?.type==="state"&&f.view?.participants?.bob,"Bob claims");
    first.send({type:"action",action:{type:"lobby_start"}});await first.next(f=>f?.type==="state"&&f.status==="playing","campaign starts");
    first.ws.close();await other.next(f=>f?.type==="state"&&f.connected===1,"disconnect count");
    const again=await open(room);again.send({type:"join",playerId:"alice"});
    const restored=await again.next(f=>f?.type==="state"&&f.status==="playing","same campaign restored");
    expect(restored.seats).toEqual(["alice","bob"]);expect(restored.connected).toBe(2);
    expect(restored.view.participants.alice.role).toBe("Президент");expect(restored.view.participants.alice.country).toBe("ZA");
    again.ws.close();other.ws.close();
  });

  it("replaces an active socket on same-player reconnect without losing the new connection", async () => {
    const room = uniq("takeover");
    const oldSocket = await open(room);
    oldSocket.send({ type: "join", playerId: "alice" });
    const initial = await oldSocket.state();
    expect(initial.connected).toBe(1);

    const replacement = await open(room);
    replacement.send({ type: "join", playerId: "alice" });
    const reclaimed = await replacement.next(
      (f) => f?.type === "state" && f.connected === 1 && f.you === "alice",
      "replacement socket to reclaim the existing player identity",
    );
    expect(reclaimed.seats).toEqual(["alice"]);

    // The old socket is closed by the server during takeover. Its delayed
    // close callback must not remove the replacement connection.
    await scheduler.wait(25);
    replacement.frames.length = 0;
    replacement.send({ type: "join", playerId: "alice" });
    const current = await replacement.next(
      (f) => f?.type === "state" && f.connected === 1,
      "replacement connection to remain registered after stale close",
    );
    expect(current.connected).toBe(1);
    expect(current.seats).toEqual(["alice"]);

    replacement.ws.close();
  });

  it("drops a departed player from the connected count", async () => {
    const r_leave = uniq("leave");
    const a = await open(r_leave);
    const b = await open(r_leave);
    a.send({ type: "join", playerId: "alice" });
    b.send({ type: "join", playerId: "bob" });
    await a.next((f) => f?.type === "state" && f.connected === 2, "both connected");

    a.frames.length = 0;
    b.frames.length = 0;
    b.ws.close();
    const afterLeave = await a.next(
      (f) => f?.type === "state" && f.connected === 1,
      "the count to drop",
    );
    // The seat is kept (bob can reclaim it); only the connection went away.
    expect(afterLeave.seats).toEqual(["alice", "bob"]);
    a.ws.close();
  });
});

describe("untrusted input", () => {
  it("rejects a non-JSON frame", async () => {
    const r_bad_json = uniq("bad-json");
    const a = await open(r_bad_json);
    a.ws.send("not json at all");
    expect((await a.error()).error).toBe("invalid json");
    a.ws.close();
  });

  it("rejects a JSON array (not an object)", async () => {
    const r_bad_shape = uniq("bad-shape");
    const a = await open(r_bad_shape);
    a.ws.send(JSON.stringify([1, 2, 3]));
    expect((await a.error()).error).toBe("expected a json object");
    a.ws.close();
  });

  it("rejects an unknown message type", async () => {
    const r_bad_type = uniq("bad-type");
    const a = await open(r_bad_type);
    a.send({ type: "definitely-not-a-thing" });
    expect((await a.error()).error).toMatch(/unknown message type/);
    a.ws.close();
  });

  it("requires a playerId on join", async () => {
    const r_no_id = uniq("no-id");
    const a = await open(r_no_id);
    a.send({ type: "join" });
    expect((await a.error()).error).toBe("playerId required");
    a.frames.length = 0;
    a.send({ type: "join", playerId: "   " });
    // Whitespace is a real id per the previous engine's clamp; what must NOT
    // happen is a crash — assert we still get a protocol frame back.
    await a.next((f) => f?.type === "state" || f?.type === "error", "any protocol frame");
    a.ws.close();
  });

  it("refuses an oversized frame instead of persisting it", async () => {
    const r_too_big = uniq("too-big");
    const a = await open(r_too_big);
    a.send({ type: "join", playerId: "alice" });
    await a.state();
    a.frames.length = 0;
    // Well over the 16 KiB frame cap.
    a.send({ type: "action", action: { blob: "x".repeat(20_000) } });
    expect((await a.error()).error).toBe("message too large");
    a.ws.close();
  });

  it("refuses an oversized action payload", async () => {
    const r_big_action = uniq("big-action");
    const a = await open(r_big_action);
    a.send({ type: "join", playerId: "alice" });
    await a.state();
    a.frames.length = 0;
    // Under the frame cap, over the 4 KiB action cap.
    a.send({ type: "action", action: { blob: "x".repeat(6_000) } });
    expect((await a.error()).error).toBe("action too large");
    a.ws.close();
  });

  it("keeps a connected unassigned participant from taking game actions", async () => {
    const room=uniq("unassigned");const host=await open(room),peer=await open(room),guest=await open(room);
    host.send({type:"join",playerId:"host"});await host.state();peer.send({type:"join",playerId:"peer"});await peer.state();guest.send({type:"join",playerId:"guest"});await guest.state();
    host.send({type:"action",action:{type:"claim_role",country:"ZA",role:"Президент",name:"Host"}});await host.next(f=>f?.type==="state"&&f.view?.participants?.host,"host claims");
    peer.send({type:"action",action:{type:"claim_role",country:"RU",role:"Президент",name:"Peer"}});await host.next(f=>f?.type==="state"&&f.view?.participants?.peer,"peer claims");
    host.send({type:"action",action:{type:"lobby_start"}});await host.next(f=>f?.type==="state"&&f.status==="playing","campaign starts");
    guest.frames.length=0;guest.send({type:"action",action:{type:"initiative",area:"civic"}});expect((await guest.error()).error).toContain("Сначала выберите роль");
    host.ws.close();peer.ws.close();guest.ws.close();
  });
});


describe("action idempotency", () => {
  async function seated(room: string) {
    const x = await open(room), o = await open(room);
    x.send({ type: "join", playerId: "alice" }); await x.state();
    o.send({ type: "join", playerId: "bob" }); await o.state();
    x.send({ type: "action", action: { type: "claim_role", country: "ZA", role: "Президент", name: "Alice" } });
    await x.next((f) => f?.type === "state" && f.view?.participants?.alice, "Alice role");
    o.send({ type: "action", action: { type: "claim_role", country: "RU", role: "Президент", name: "Bob" } });
    await x.next((f) => f?.type === "state" && f.view?.participants?.bob, "Bob role");
    x.send({ type: "action", action: { type: "lobby_start" } });
    await x.next((f) => f?.type === "state" && f.status === "playing", "game starts");
    await o.next((f) => f?.type === "state" && f.status === "playing", "peer sees game start");
    x.frames.length = 0; o.frames.length = 0;
    return { x, o };
  }

  it("applies the same actionId and payload only once", async () => {
    const { x, o } = await seated(uniq("idempotent"));
    const action = { type: "team_message", message: "Один и тот же приказ" };
    x.send({ type: "action", action, actionId: "action-duplicate-001" });
    x.send({ type: "action", action, actionId: "action-duplicate-001" });
    await o.next(
      (f) => f?.type === "state" && f.view?.teamMessages?.ZA?.some((m: any) => m.message === action.message),
      "committed action",
    );
    await scheduler.wait(50);
    const latest = [...o.frames as any[]].reverse().find((f) => f?.type === "state");
    expect(latest.view.teamMessages.ZA.filter((m: any) => m.message === action.message)).toHaveLength(1);
    x.ws.close(); o.ws.close();
  });

  it("acknowledges a committed action and a deduplicated retry", async () => {
    const { x, o } = await seated(uniq("idempotency-ack"));
    const action = { type: "team_message", message: "Подтверждение команды" };
    x.send({ type: "action", action, actionId: "action-ack-001" });
    const ack1 = await x.next((f) => f?.type === "action_ack" && f.actionId === "action-ack-001", "first action acknowledgement");
    expect(ack1.type).toBe("action_ack");
    x.send({ type: "action", action, actionId: "action-ack-001" });
    const ack2 = await x.next((f) => f?.type === "action_ack" && f.actionId === "action-ack-001", "retry acknowledgement");
    expect(ack2.type).toBe("action_ack");
    const latest = [...o.frames as any[]].reverse().find((f) => f?.type === "state");
    expect(latest.view.teamMessages.ZA.filter((m: any) => m.message === action.message)).toHaveLength(1);
    x.ws.close(); o.ws.close();
  });

  it("rejects reuse of an actionId with a different payload", async () => {
    const { x, o } = await seated(uniq("idempotency-conflict"));
    x.send({ type: "action", action: { type: "team_message", message: "Первый приказ" }, actionId: "action-conflict-001" });
    await o.next((f) => f?.type === "state" && f.view?.teamMessages?.ZA?.some((m: any) => m.message === "Первый приказ"), "first action");
    x.frames.length = 0;
    x.send({ type: "action", action: { type: "team_message", message: "Другой приказ" }, actionId: "action-conflict-001" });
    expect((await x.error()).error).toBe("actionId already used with a different payload");
    const latest = [...o.frames as any[]].reverse().find((f) => f?.type === "state");
    expect(latest.view.teamMessages.ZA.some((m: any) => m.message === "Другой приказ")).toBe(false);
    x.ws.close(); o.ws.close();
  });

  it("persists action receipts across reconnect for the same player", async () => {
    const room = uniq("idempotency-reconnect");
    const first = await open(room), peer = await open(room);
    first.send({ type: "join", playerId: "alice" }); await first.state();
    peer.send({ type: "join", playerId: "bob" }); await peer.state();
    first.send({ type: "action", action: { type: "claim_role", country: "ZA", role: "Президент", name: "Alice" } });
    await first.next((f) => f?.type === "state" && f.view?.participants?.alice, "Alice role");
    peer.send({ type: "action", action: { type: "claim_role", country: "RU", role: "Президент", name: "Bob" } });
    await peer.next((f) => f?.type === "state" && f.view?.participants?.bob, "Bob role");
    first.send({ type: "action", action: { type: "lobby_start" } });
    await first.next((f) => f?.type === "state" && f.status === "playing", "game starts");
    const action = { type: "team_message", message: "Повтор после reconnect" };
    first.send({ type: "action", action, actionId: "action-reconnect-001" });
    await peer.next((f) => f?.type === "state" && f.view?.teamMessages?.ZA?.some((m: any) => m.message === action.message), "first commit");
    first.ws.close();
    const replacement = await open(room);
    replacement.send({ type: "join", playerId: "alice" });
    await replacement.state();
    replacement.send({ type: "action", action, actionId: "action-reconnect-001" });
    await replacement.next((f) => f?.type === "state" && f.view?.teamMessages?.ZA?.some((m: any) => m.message === action.message), "deduplicated replay");
    await scheduler.wait(30);
    const latest = [...peer.frames as any[]].reverse().find((f) => f?.type === "state");
    expect(latest.view.teamMessages.ZA.filter((m: any) => m.message === action.message)).toHaveLength(1);
    replacement.ws.close(); peer.ws.close();
  });
});
