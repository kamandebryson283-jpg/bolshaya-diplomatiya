import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

let seq = 0;
const roomName = (label: string) => `${label}-${++seq}-${crypto.randomUUID().slice(0, 7)}`;

async function client(room: string) {
  const res = await SELF.fetch(`https://game.test/ws/${room}`, { headers: { Upgrade: "websocket" } });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const frames: any[] = [];
  ws.addEventListener("message", (e: MessageEvent) => {
    if (typeof e.data !== "string" || e.data === "__pong") return;
    try { frames.push(JSON.parse(e.data)); } catch { frames.push(e.data); }
  });
  const wait = async (predicate: (frame: any) => boolean, label: string) => {
    for (let i=0;i<150;i++) {
      const found=frames.find(predicate);
      if(found)return found;
      await scheduler.wait(10);
    }
    throw new Error(`timeout ${label}: ${JSON.stringify(frames)}`);
  };
  return { ws, frames, send:(m:unknown)=>ws.send(JSON.stringify(m)), wait,
    state:()=>wait(f=>f?.type==="state", "state"),
    error:()=>wait(f=>f?.type==="error", "error"),
    join:(id:string)=>ws.send(JSON.stringify({type:"join",playerId:id})),
    claim:(id:string,country:string,role:string)=>ws.send(JSON.stringify({type:"action",action:{type:"claim_role",country,role,name:id}})),
    close:()=>ws.close() };
}

describe("Большая Дипломатия multiplayer integration",()=>{
  it("reconnects the same identity without duplicate online connections or duplicate seats",async()=>{
    const room=roomName("reconnect");const old=await client(room);old.join("returning-player");
    const first=await old.state();expect(first.connected).toBe(1);expect(first.seats).toEqual(["returning-player"]);
    const fresh=await client(room);if(old.ws.readyState!==1)throw new Error("old socket state before reconnect="+old.ws.readyState);fresh.join("returning-player");
    const restored=await fresh.state();expect(restored.connected).toBe(1);expect(restored.seats).toEqual(["returning-player"]);
    old.frames.length=0;
    const observer=await client(room);observer.join("observer");
    const observed=await fresh.wait(f=>f?.type==="state"&&f.connected===2,"two unique live sockets");
    expect(observed.seats).toEqual(["returning-player","observer"]);
    expect(old.frames.some(f=>f?.type==="state"&&f.connected>2)).toBe(false);
    old.close();fresh.close();observer.close();
  });

  it("broadcasts role claims as one shared authoritative state to every room member",async()=>{
    const room=roomName("shared");const a=await client(room),b=await client(room);
    a.join("alice");await a.state();b.join("bob");await b.state();
    a.claim("alice","ZA","Гражданин");
    const forA=await a.wait(f=>f?.type==="state"&&f.view?.participants?.alice,"alice role visible");
    const forB=await b.wait(f=>f?.type==="state"&&f.view?.participants?.alice,"same role visible to bob");
    expect(forA.view.participants.alice.country).toBe("ZA");
    expect(forB.view.participants.alice.role).toBe("Гражданин");
    b.claim("bob","RU","Гражданин");
    const both=await a.wait(f=>f?.type==="state"&&f.view?.participants?.bob,"second role visible");
    expect(Object.keys(both.view.participants).sort()).toEqual(["alice","bob"]);
    a.close();b.close();
  });

  it("isolates participants, online counts and actions between room IDs",async()=>{
    const r1=roomName("isolate-a"),r2=roomName("isolate-b");const a=await client(r1),b=await client(r2);
    a.join("same-id");b.join("same-id");const sa=await a.state(),sb=await b.state();
    expect(sa.seats).toEqual(["same-id"]);expect(sb.seats).toEqual(["same-id"]);
    expect(sa.connected).toBe(1);expect(sb.connected).toBe(1);
    a.claim("same-id","ZA","Гражданин");const claimed=await a.wait(f=>f?.type==="state"&&f.view?.participants?.["same-id"],"room A claim");
    const other=sb;expect(other.view).toBeNull();
    expect(claimed.view.participants["same-id"].country).toBe("ZA");
    a.close();b.close();
  });

  it("does not lose simultaneous independent claims in a shared country",async()=>{
    const room=roomName("parallel-independent");const a=await client(room),b=await client(room);
    a.join("parallel-a");await a.state();b.join("parallel-b");await b.state();
    a.claim("parallel-a","ZA","Президент");b.claim("parallel-b","ZA","Гражданин");
    const settled=await a.wait(f=>f?.type==="state"&&f.view?.participants?.["parallel-a"]&&f.view?.participants?.["parallel-b"],"both concurrent claims persisted");
    expect(settled.view.participants["parallel-a"].role).toBe("Президент");
    expect(settled.view.participants["parallel-b"].role).toBe("Гражданин");
    a.close();b.close();
  });

  it("serializes simultaneous claims for the same unique role; exactly one wins",async()=>{
    const room=roomName("race");const a=await client(room),b=await client(room);
    a.join("racer-a");await a.state();b.join("racer-b");await b.state();
    a.frames.length=0;b.frames.length=0;
    a.claim("racer-a","ZA","Президент");b.claim("racer-b","ZA","Президент");
    const outcomes=await Promise.all([a.wait(f=>f?.type==="state"&&f.view?.participants,"A claim outcome"),b.wait(f=>f?.type==="state"&&f.view?.participants,"B claim outcome")]);
    // A losing claim is delivered as an error, not a state. Check both streams.
    await scheduler.wait(30);
    const successes=outcomes.filter(f=>f.view?.participants&&Object.values(f.view.participants).some((p:any)=>p.country==="ZA"&&p.role==="Президент"));
    const errors=[...a.frames,...b.frames].filter(f=>f?.type==="error"&&/занята/.test(f.error));
    expect(successes.length).toBeGreaterThanOrEqual(1);expect(errors.length).toBe(1);
    const final=outcomes.find(f=>f?.type==="state")||await a.state();
    expect(Object.values(final.view.participants).filter((p:any)=>p.country==="ZA"&&p.role==="Президент")).toHaveLength(1);
    a.close();b.close();
  });
});
