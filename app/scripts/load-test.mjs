#!/usr/bin/env bun
/**
 * Staging-only WebSocket fan-out smoke/load test.
 *
 * Usage:
 *   BASE_URL=https://bolshaya-diplomatiya-staging.<account>.workers.dev \
 *   LOAD_SIZES=10 bun scripts/load-test.mjs
 *
 * A 100-client run requires ALLOW_100_CLIENTS=YES.
 * This intentionally uses only Bun's built-in WebSocket implementation.
 */

const base = process.env.BASE_URL;
if (!base) {
  console.error("Set BASE_URL to the isolated Cloudflare staging workers.dev URL.");
  process.exit(2);
}

let target;
try {
  target = new URL(base);
} catch {
  console.error("BASE_URL must be a valid absolute URL.");
  process.exit(2);
}

if (target.protocol !== "https:" ||
    !target.hostname.startsWith("bolshaya-diplomatiya-staging.") ||
    !target.hostname.endsWith(".workers.dev")) {
  console.error("Safety stop: BASE_URL must be the bolshaya-diplomatiya-staging workers.dev host.");
  process.exit(2);
}

const requested = (process.env.LOAD_SIZES ?? "10")
  .split(",").map((v) => Number(v.trim()));
if (!requested.length || requested.some((n) => !Number.isInteger(n) || n < 1 || n > 100)) {
  console.error("LOAD_SIZES must be comma-separated integers from 1 to 100.");
  process.exit(2);
}
if (requested.includes(100) && process.env.ALLOW_100_CLIENTS !== "YES") {
  console.error("A 100-client run requires ALLOW_100_CLIENTS=YES after checking staging quotas.");
  process.exit(2);
}

const timeoutMs = Number(process.env.TIMEOUT_MS ?? 20_000);
if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
  console.error("TIMEOUT_MS must be between 1000 and 120000.");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, label, timeout = timeoutMs) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
};

function makeClient(url, playerId) {
  const ws = new WebSocket(url);
  let lastState = null;
  let error = null;
  let messages = 0;
  let bytes = 0;
  ws.addEventListener("message", (event) => {
    const raw = typeof event.data === "string" ? event.data : "";
    messages++;
    bytes += new TextEncoder().encode(raw).byteLength;
    if (raw === "__pong") return;
    try {
      const frame = JSON.parse(raw);
      if (frame?.type === "state") lastState = frame;
      if (frame?.type === "error") error = frame.error ?? "server error";
    } catch {
      error = "server sent non-JSON protocol frame";
    }
  });
  return {
    ws, playerId,
    get lastState() { return lastState; },
    get error() { return error; },
    get messages() { return messages; },
    get bytes() { return bytes; },
  };
}

async function runSize(size) {
  const room = `load-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const url = new URL(`/ws/${room}`, target);
  url.protocol = "wss:";
  const clients = [];
  const started = performance.now();

  try {
    for (let i = 0; i < size; i++) clients.push(makeClient(url.toString(), `load-player-${i + 1}`));

    await Promise.all(clients.map((client) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket connect timeout")), timeoutMs);
      client.ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      client.ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("WebSocket connection failed")); }, { once: true });
    })));

    const joinStarted = performance.now();
    for (const client of clients) {
      client.ws.send(JSON.stringify({ type: "join", playerId: client.playerId }));
    }

    await waitFor(() => clients.every((c) => c.error || c.lastState?.connected === size),
      `all ${size} clients to observe connected=${size}`);

    const errors = clients.filter((c) => c.error);
    if (errors.length) throw new Error(`Server protocol errors: ${errors.map((c) => c.error).join("; ")}`);

    const badSeats = clients.filter((c) => !Array.isArray(c.lastState?.seats) ||
      c.lastState.seats.length !== size);
    if (badSeats.length) throw new Error(`${badSeats.length} clients observed an incorrect seat count`);

    const result = {
      clients: size,
      room,
      connect_ms: Math.round(joinStarted - started),
      fanout_ms: Math.round(performance.now() - joinStarted),
      total_ms: Math.round(performance.now() - started),
      inbound_frames: clients.reduce((sum, c) => sum + c.messages, 0),
      inbound_bytes: clients.reduce((sum, c) => sum + c.bytes, 0),
      observed_connected: clients.every((c) => c.lastState?.connected === size),
      observed_seats: clients.every((c) => c.lastState?.seats?.length === size),
    };
    console.log(JSON.stringify(result));
    return result;
  } finally {
    for (const client of clients) {
      try { client.ws.close(1000, "load test complete"); } catch {}
    }
    await sleep(150);
  }
}

const results = [];
for (const size of requested) {
  console.log(`Starting ${size}-client staging room`);
  results.push(await runSize(size));
  await sleep(1_000);
}

console.log(JSON.stringify({ summary: results }, null, 2));
