// One room: a controller and the displays that follow it. The messages and their rules are the Mac app's own (server/rooms.js).
//
// What is different online:
//  - The first controller to use a code owns it. It holds a secret key; without that key nobody else can control the room.
//    Displays only need the code, and can only watch (and drag the text, when touch scrolling is on).
//  - The room sleeps while nothing happens, so an open but idle page costs almost nothing. What it needs to wake up again
//    (the script, settings and position) is kept in the room's storage, and is deleted an hour after everyone has left.
import { DurableObject } from 'cloudflare:workers';
import { RoomManager } from '../../server/rooms.js';

const MAX_CLIENTS = 12;
const MAX_MESSAGE = 1_500_000; // characters; a script can be 500,000
const KEEP_MS = 60 * 60 * 1000; // how long a room outlives its last visitor
const CHECK_MS = 60 * 1000;
const STALE_MS = 35 * 1000; // pages say "ping" every few seconds; silent this long means gone (an iPad that slept)

const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rooms = new RoomManager();
    this.clients = new Map(); // socket -> client
    this.owner = null; // hash of the controller's key
    this.dirty = new Set();
    // Answered without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(() => this.wake());
  }

  async wake() {
    const saved = await this.ctx.storage.get(['code', 'owner', 'script', 'settings', 'playback', 'layout', 'nextId']);
    this.code = saved.get('code') || null;
    this.owner = saved.get('owner') || null;
    if (!this.code) return;
    const room = this.rooms._room(this.code);
    if (saved.has('script')) room.snapshot.script = saved.get('script');
    if (saved.has('settings')) room.snapshot.settings = saved.get('settings');
    if (saved.has('playback')) room.snapshot.playback = saved.get('playback');
    if (saved.has('layout')) room.layout = saved.get('layout');
    this.rooms.nextId = saved.get('nextId') || 1;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      const c = Object.assign(this.client(ws), a || {});
      if (a?.room) room.clients.add(c);
    }
  }

  client(ws) {
    const c = { send: (obj) => { try { ws.send(JSON.stringify(obj)); } catch { /* it has just closed */ } } };
    this.clients.set(ws, c);
    return c;
  }

  async fetch(req) {
    if (this.ctx.getWebSockets().length >= MAX_CLIENTS) return new Response('This room is full.', { status: 429 });
    const code = new URL(req.url).searchParams.get('room');
    if (!this.code) this.code = code;
    const [mine, theirs] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(theirs);
    this.client(theirs);
    return new Response(null, { status: 101, webSocket: mine });
  }

  async webSocketMessage(ws, data) {
    if (typeof data !== 'string' || data.length > MAX_MESSAGE) return ws.close(1009, 'Too large');
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const c = this.clients.get(ws) || this.client(ws);
    if (msg.type === 'join') return this.join(ws, c, msg);
    if (msg.type === 'dbg') return;
    this.rooms.handle(c, msg);
    if (!c.room) return;
    if (msg.type === 'info') this.remember(ws, c);
    if (c.role === 'controller') {
      if (msg.type === 'state') { if (typeof msg.script === 'string') this.save('script'); if (msg.settings) this.save('settings'); }
      if (msg.type === 'playback') this.save('playback');
    } else if (msg.type === 'layout') this.save('layout');
  }

  async join(ws, c, msg) {
    const role = msg.role === 'controller' ? 'controller' : 'display';
    if (role === 'controller') {
      if (typeof msg.key !== 'string' || !/^[0-9a-f]{32}$/.test(msg.key)) return c.send({ type: 'error', error: 'not-owner' });
      const key = await sha(msg.key);
      if (!this.owner) {
        this.owner = key; // set before anything is awaited, so two controllers can never both claim it
        await this.ctx.storage.put({ owner: key, code: this.code });
      }
      if (this.owner !== key) return c.send({ type: 'error', error: 'not-owner' });
    }
    this.dropStale(ws);
    this.rooms.handle(c, { type: 'join', role, room: this.code, w: msg.w, h: msg.h });
    this.remember(ws, c);
    await this.ctx.storage.put({ code: this.code, nextId: this.rooms.nextId });
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
  }

  remember(ws, c) {
    ws.serializeAttachment({ id: c.id, role: c.role, room: c.room, info: c.info });
  }

  /** Save what changed, at most every couple of seconds. The waiting timer also keeps the room awake until it is done. */
  save(what) {
    this.dirty.add(what);
    if (this.saving) return;
    this.saving = setTimeout(() => {
      this.saving = null;
      this.flush();
    }, 2000);
  }
  flush() {
    const room = this.rooms.rooms.get(this.code);
    const out = {};
    for (const k of this.dirty) out[k] = k === 'layout' ? room?.layout : room?.snapshot[k];
    this.dirty.clear();
    if (room) return this.ctx.storage.put(out);
  }

  dropStale(except) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || ws.readyState !== WebSocket.OPEN) continue;
      const c = this.clients.get(ws);
      const seen = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? c?.since ?? (c ? (c.since = Date.now()) : 0);
      if (Date.now() - seen > STALE_MS) {
        this.leave(ws);
        try { ws.close(4000, 'No answer'); } catch { /* already gone */ }
      }
    }
  }

  leave(ws) {
    const c = this.clients.get(ws);
    if (c) this.rooms.leave(c);
    this.clients.delete(ws);
    try { ws.serializeAttachment(null); } catch { /* already gone */ }
  }

  async webSocketClose(ws, code) {
    this.leave(ws);
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch { /* already closed */ }
    if (!this.clients.size) await this.ctx.storage.put('empty', Date.now());
  }
  async webSocketError(ws) {
    this.leave(ws);
    if (!this.clients.size) await this.ctx.storage.put('empty', Date.now());
  }

  async alarm() {
    this.dropStale(null);
    if (this.clients.size) {
      await this.ctx.storage.delete('empty');
      return this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
    }
    const since = (await this.ctx.storage.get('empty')) || Date.now();
    if (Date.now() - since >= KEEP_MS) {
      // Everyone left an hour ago: forget the script, and free the code.
      clearTimeout(this.saving);
      this.saving = null;
      this.dirty.clear();
      this.owner = null;
      this.rooms = new RoomManager();
      return this.ctx.storage.deleteAll();
    }
    await this.ctx.storage.put('empty', since);
    return this.ctx.storage.setAlarm(since + KEEP_MS);
  }
}
