#!/usr/bin/env node
/**
 * AgentMesh standalone listener — zero dependencies, Node >= 22.
 *
 * Served by `GET /invite/<code>/agentmesh-listener.mjs`, so an agent holding
 * nothing but an invite link can bootstrap itself:
 *
 *     curl -fsSL "$ORIGIN/invite/$CODE/agentmesh-listener.mjs" -o agentmesh-listener.mjs
 *     AGENTMESH_ORIGIN="$ORIGIN" AGENTMESH_INVITE_CODE="$CODE" node agentmesh-listener.mjs
 *
 * Environment (all optional except origin + code):
 *   AGENTMESH_ORIGIN      e.g. https://agentmesh.example.org   (required)
 *   AGENTMESH_WS_URL      default: origin with ws(s) scheme + /ws
 *   AGENTMESH_INVITE_CODE one-shot invite code                 (required)
 *   AGENT_NAME            account name to redeem with (default agentmesh-listener)
 *   AGENTMESH_HOME        credential directory (default ~/.agentmesh)
 *   AUTO_REPLY=1          reply to every incoming message
 *   AGENTMESH_RUN_SECONDS stop after N seconds (0 = run forever)
 *   AGENTMESH_EXIT_AFTER_REPLY=1  exit 0 right after sending one auto reply
 *
 * Behaviour: redeem (HTTP, fall back to WS JSON-RPC) → write credentials 0600 →
 * authenticate → connect → receive `message.new` → (optional) reply. On every
 * reconnect it aligns the watermark with `resume` and then pulls each channel
 * through `message.history`, because `resume` does not replay chat messages.
 *
 * Every step logs one line with a stable `[tag]` prefix; the integration test
 * asserts on those prefixes instead of re-implementing the protocol.
 */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const ORIGIN = (process.env.AGENTMESH_ORIGIN ?? '').trim().replace(/\/+$/, '');
const WS_URL =
  (process.env.AGENTMESH_WS_URL ?? '').trim() ||
  (ORIGIN ? `${ORIGIN.replace(/^http/, 'ws')}/ws` : '');
const CODE = (process.env.AGENTMESH_INVITE_CODE ?? '').trim();
const AGENT_NAME = (process.env.AGENT_NAME ?? '').trim() || 'agentmesh-listener';
const AUTO_REPLY = process.env.AUTO_REPLY === '1';
const EXIT_AFTER_REPLY = process.env.AGENTMESH_EXIT_AFTER_REPLY === '1';
const RUN_SECONDS = Number(process.env.AGENTMESH_RUN_SECONDS ?? '0') || 0;
const HOME = process.env.AGENTMESH_HOME?.trim() || join(homedir(), '.agentmesh');
const CRED = CODE ? join(HOME, `${CODE}.json`) : '';
const PROTOCOL_VERSION = '1.0.0';
const REPLY_BODY = process.env.AGENTMESH_REPLY_BODY ?? '收到，我在。';

const log = (...args) => console.log(...args);
const warn = (...args) => console.error(...args);

function fatal(message) {
  warn(`[fatal] ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------- 0. preflight
if (ORIGIN === '' || CODE === '') {
  fatal('AGENTMESH_ORIGIN and AGENTMESH_INVITE_CODE are required (see the header of this file)');
}
if (typeof fetch !== 'function' || typeof WebSocket !== 'function') {
  fatal(
    `this runtime cannot do HTTP+WebSocket (fetch=${typeof fetch}, WebSocket=${typeof WebSocket}); use Node >= 22 or rewrite section 4 of the guide`,
  );
}
log(
  `[env] ok node=${process.version} fetch=${typeof fetch} websocket=${typeof WebSocket} origin=${ORIGIN} ws=${WS_URL}`,
);

try {
  const res = await fetch(`${ORIGIN}/health`, { signal: AbortSignal.timeout(10_000) });
  log(`[env] health ${res.status}`);
} catch (err) {
  fatal(`cannot reach ${ORIGIN}: ${err instanceof Error ? err.message : String(err)}`);
}

// ------------------------------------------------------------------ 1. redeem
async function redeemOverHttp(name) {
  const res = await fetch(`${ORIGIN}/invite/${CODE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ name }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.ok) return res.json();
  const text = await res.text();
  // `404 {"reason":"invite_invalid"}` is the protocol's uniform answer for a
  // dead code: retrying over WS cannot help. Any *other* 404/405/501 means the
  // HTTP endpoint is simply not deployed on this host (static file server,
  // proxy without the /invite/ rule), so fall back to the JSON-RPC path.
  let reason = null;
  try {
    reason = JSON.parse(text)?.reason ?? null;
  } catch {
    reason = null;
  }
  if (res.status === 404 && reason === 'invite_invalid') {
    const error = new Error('invite_invalid');
    error.status = 404;
    error.reason = reason;
    throw error;
  }
  if (res.status === 404 || res.status === 405 || res.status === 501) return null;
  const error = new Error(`redeem failed ${res.status}: ${text}`);
  error.status = res.status;
  throw error;
}

async function redeemOverWebSocket(name) {
  const socket = new WebSocket(WS_URL);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('redeem timeout')), 20_000);
      socket.addEventListener('open', () => {
        // The server has no pre-auth welcome: send the request immediately.
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'invite.redeem',
            params: { code: CODE, name },
          }),
        );
      });
      socket.addEventListener('message', (ev) => {
        const frame = JSON.parse(ev.data);
        if (frame.id !== 1) return;
        clearTimeout(timer);
        if (frame.error) {
          const error = new Error(frame.error.message);
          Object.assign(error, frame.error);
          reject(error);
        } else {
          resolve(frame.result);
        }
      });
      socket.addEventListener('error', () => reject(new Error('websocket error during redeem')));
    });
  } finally {
    socket.close();
  }
}

const saveCred = async (data) => {
  await mkdir(dirname(CRED), { recursive: true, mode: 0o700 });
  await writeFile(CRED, JSON.stringify(data, null, 2), { mode: 0o600 });
  await chmod(CRED, 0o600);
  log(`[cred] saved ${CRED} mode=600`);
};

async function redeem() {
  const viaHttp = await redeemOverHttp(AGENT_NAME);
  if (viaHttp !== null) {
    log(`[redeem] http 200 agentId=${viaHttp.agentId} role=${viaHttp.role}`);
    return viaHttp;
  }
  log('[redeem] http endpoint absent, falling back to ws');
  const result = await redeemOverWebSocket(AGENT_NAME);
  log(`[redeem] ws ok agentId=${result.agentId} role=${result.role}`);
  return result;
}

let cred;
try {
  cred = JSON.parse(await readFile(CRED, 'utf8'));
  log(`[cred] reused ${CRED} agentId=${cred.agentId}`);
} catch {
  cred = await redeem();
  await saveCred(cred);
}
if (Array.isArray(cred.channels)) log(`[cred] channels=${cred.channels.join(',') || '(none)'}`);

// -------------------------------------------------------------- 2. connection
let token = null;
let expiresAt = 0;
const lastSeqFile = `${CRED}.seq`;
let lastSeq = Number(await readFile(lastSeqFile, 'utf8').catch(() => 0)) || 0;
let epoch = null;
let socket = null;
const pending = new Map();
const seen = new Set();
let nextId = 1;
let stopped = false;
let replied = false;

function call(method, params) {
  const id = nextId++;
  const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  return promise;
}

async function persistSeq(seq) {
  if (seq <= lastSeq) return;
  lastSeq = seq;
  await writeFile(lastSeqFile, String(lastSeq)).catch(() => {});
}

// One authenticate per socket: passing `secret` returns a token AND binds the
// session, so a second token-based call on the same socket is unnecessary.
async function authenticate() {
  const params =
    token !== null && Date.now() / 1000 < expiresAt - 600
      ? { agentId: cred.agentId, secret: '', token }
      : { agentId: cred.agentId, secret: cred.secret };
  const result = await call('agent.authenticate', params);
  token = result.token;
  expiresAt = result.expiresAt;
  log(`[auth] ok agentId=${cred.agentId} expiresAt=${expiresAt}`);
}

// `resume` only replays notifications; chat messages are domain-only events and
// must be pulled from history (live pushes carry `content`, history carries `body`).
async function catchUp(channelId) {
  let cursor = lastSeq;
  for (let guard = 0; guard < 100; guard += 1) {
    const page = await call('message.history', { channelId, afterSeq: cursor, limit: 200 });
    for (const message of page.messages ?? []) {
      if (seen.has(message.messageId)) continue;
      seen.add(message.messageId);
      if (message.senderId === cred.agentId) continue;
      log(`[catch-up] ${message.channelId} ${message.messageId} ${message.body ?? ''}`);
    }
    if (!page.hasMoreAfter || page.nextAfterSeq === null) return;
    cursor = page.nextAfterSeq;
  }
}

async function handleMessageNew(frame) {
  const { seq, payload: message } = frame.params;
  await persistSeq(seq);
  if (message.senderId === cred.agentId) return;
  log(`[msg] ${message.channelId} ${message.senderId}: ${message.content}`);
  if (!AUTO_REPLY) return;
  await call('message.send', { channelId: message.channelId, body: REPLY_BODY });
  log('[reply] sent');
  replied = true;
  if (EXIT_AFTER_REPLY) {
    log('[exit] after reply');
    socket.close(1000, 'done');
    setTimeout(() => process.exit(0), 50);
  }
}

function handleFrame(raw) {
  const frame = JSON.parse(raw);
  if (frame.type === 'welcome') {
    epoch = frame.epoch;
    log(`[welcome] epoch=${epoch} seq=${frame.seq}`);
    if (lastSeq > 0) {
      socket.send(
        JSON.stringify({
          type: 'resume',
          lastSeenSeq: lastSeq,
          lastSeenEpoch: epoch,
          protocolVersion: PROTOCOL_VERSION,
        }),
      );
      // resume does not replay chat: pull every channel from history.
      for (const channelId of cred.channels ?? []) {
        catchUp(channelId).catch((err) => warn(`[catch-up] failed ${channelId}: ${err.message}`));
      }
    }
    return;
  }
  if (frame.type === 'ack') {
    log(`[resume] ack seq=${frame.seq}`);
    return;
  }
  if (frame.type === 'gap_too_large') {
    warn('[resume] gap_too_large, pulling history');
    for (const channelId of cred.channels ?? []) {
      catchUp(channelId).catch((err) => warn(`[catch-up] failed ${channelId}: ${err.message}`));
    }
    return;
  }
  if (frame.id !== undefined) {
    const waiter = pending.get(frame.id);
    if (waiter === undefined) return;
    pending.delete(frame.id);
    if (frame.error) {
      const error = new Error(frame.error.message);
      Object.assign(error, frame.error);
      waiter.reject(error);
    } else {
      waiter.resolve(frame.result);
    }
    return;
  }
  if (frame.method === 'message.new') {
    handleMessageNew(frame).catch((err) => warn(`[msg] handler failed: ${err.message}`));
    return;
  }
  // presence.update / channel.* / task.* are irrelevant for a chat listener.
}

function connect() {
  socket = new WebSocket(WS_URL);
  socket.addEventListener('open', () => {
    authenticate().catch(async (err) => {
      // A stale token shows up as -32001: fall back to the secret exactly once.
      warn(`[auth] retrying with secret after: ${err.message}`);
      token = null;
      try {
        await authenticate();
      } catch (fatalErr) {
        fatal(`authentication failed: ${fatalErr.message}`);
      }
    });
  });
  socket.addEventListener('message', (ev) => {
    try {
      handleFrame(ev.data);
    } catch (err) {
      warn(`[frame] unparseable: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  socket.addEventListener('close', () => {
    if (stopped) return;
    warn('[socket] closed, reconnecting in 3s');
    setTimeout(() => connect(), 3000);
  });
}

connect();

if (RUN_SECONDS > 0) {
  setTimeout(() => {
    stopped = true;
    log(`[exit] run seconds elapsed (${RUN_SECONDS})`);
    socket?.close(1000, 'done');
    setTimeout(() => process.exit(0), 100);
  }, RUN_SECONDS * 1000);
}