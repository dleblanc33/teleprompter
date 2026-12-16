// Transport-agnostic room logic. A "client" is any object with send(obj);
// the manager sets client.role / client.room / client.info on it.

import { sanitizeSettings, DEFAULT_SETTINGS } from '../shared/settings.js';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I L O 0 1
export const MAX_SCRIPT_CHARS = 500_000;
const MAC_ACTIONS = ['play', 'voice', 'speed', 'seek'];

export function normalizeRoom(s) {
  return String(s ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

const finite = (v, lo, hi, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};

export class RoomManager {
  constructor({ now = Date.now, random = Math.random, ttlMs = 24 * 3600e3 } = {}) {
    this.now = now;
    this.random = random;
    this.ttlMs = ttlMs;
    this.rooms = new Map();
    this.nextId = 1;
  }

  createCode() {
    for (let tries = 0; tries < 100; tries++) {
      let c = '';
      for (let i = 0; i < 5; i++) c += CODE_ALPHABET[Math.floor(this.random() * CODE_ALPHABET.length)];
      if (!this.rooms.has(c)) return c;
    }
    throw new Error('could not allocate room code');
  }

  _room(code) {
    let r = this.rooms.get(code);
    if (!r) {
      r = {
        code,
        clients: new Set(),
        lastActive: this.now(),
        snapshot: { script: '', settings: { ...DEFAULT_SETTINGS }, playback: null, countdown: null },
      };
      this.rooms.set(code, r);
    }
    return r;
  }

  _broadcast(room, obj, except = null) {
    for (const c of room.clients) if (c !== except) c.send(obj);
  }

  _presence(room) {
    const displays = [];
    let controllers = 0;
    let macs = 0; // Mac prompter windows (the small native window under the Mac's camera)
    for (const c of room.clients) {
      if (c.role === 'display') displays.push({ id: c.id, w: c.info?.w ?? null, h: c.info?.h ?? null });
      else if (c.role === 'mac') macs++;
      else controllers++;
    }
    const msg = { type: 'presence', displays, controllers, macs };
    for (const c of room.clients) if (c.role === 'controller') c.send(msg);
  }

  handle(client, msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    if (msg.type === 'ping') return client.send({ type: 'pong', c: msg.c, s: this.now() });
    if (msg.type === 'join') return this._join(client, msg);

    const room = client.room && this.rooms.get(client.room);
    if (!room) return;
    room.lastActive = this.now();

    if (client.role === 'mac') {
      // The Mac prompter window only shows the script. Its buttons and keys ask the controller to act.
      if (msg.type === 'cmd' && MAC_ACTIONS.includes(msg.action)) {
        const out = { type: 'maccmd', action: msg.action };
        if (msg.action === 'speed') out.value = finite(msg.value, -100, 100, 0);
        if (msg.action === 'seek') out.value = finite(msg.value, 0, 1e7, 0);
        for (const c of room.clients) if (c.role === 'controller') c.send(out);
      }
      return;
    }

    if (client.role === 'display') {
      if (msg.type === 'layout' && typeof msg.sig === 'string' && msg.sig.length < 200 && Array.isArray(msg.starts) && msg.starts.length <= 200_000) {
        const starts = msg.starts.filter((n) => Number.isInteger(n) && n >= 0);
        room.layout = { type: 'layout', sig: msg.sig, starts };
        for (const c of room.clients) if (c.role === 'controller') c.send(room.layout);
        return;
      }
      if (msg.type === 'dbg') {
        // Debug lines from a display opened with ?debug=1; printed only when the server runs with TP_DEBUG=1.
        if (process.env.TP_DEBUG === '1' && typeof msg.msg === 'string') console.log(`[display ${client.id ?? '?'}] ${msg.msg.slice(0, 200)}`);
        return;
      }
      if (msg.type === 'scrub') {
        // A finger dragging the text on the display: the controller decides what to do with it.
        const out = { type: 'scrub', pos: finite(msg.pos, 0, 1e7, 0), end: !!msg.end };
        for (const c of room.clients) if (c.role === 'controller') c.send(out);
        return;
      }
      if (msg.type === 'info') {
        client.info = { w: finite(msg.w, 1, 20000, null), h: finite(msg.h, 1, 20000, null) };
        this._presence(room);
      }
      return;
    }

    // controller messages
    const snap = room.snapshot;
    switch (msg.type) {
      case 'state': {
        const out = { type: 'state' };
        if (typeof msg.script === 'string') {
          snap.script = msg.script.slice(0, MAX_SCRIPT_CHARS);
          out.script = snap.script;
        }
        if (msg.settings && typeof msg.settings === 'object') {
          snap.settings = sanitizeSettings(msg.settings, snap.settings);
          out.settings = snap.settings;
        }
        this._broadcast(room, out, client);
        break;
      }
      case 'playback': {
        const pb = {
          type: 'playback',
          playing: !!msg.playing,
          wpm: finite(msg.wpm, 20, 600, 140),
          pos: finite(msg.pos, 0, 1e7, 0),
          t: this.now(), // authoritative timestamp; everyone converts via clock sync
        };
        if (msg.ease != null) pb.ease = finite(msg.ease, 0, 5000, 300);
        snap.playback = pb;
        this._broadcast(room, pb); // echo to sender too, so every view shares the same t
        break;
      }
      case 'countdown': {
        const n = msg.n == null ? null : finite(msg.n, 0, 60, null);
        snap.countdown = n;
        this._broadcast(room, { type: 'countdown', n }, client);
        break;
      }
      case 'mac': {
        // What the Mac prompter window needs to know from the controller (is voice tracking on).
        room.mac = { type: 'mac', voice: !!msg.voice };
        for (const c of room.clients) if (c.role === 'mac') c.send(room.mac);
        break;
      }
    }
  }

  _join(client, msg) {
    this.leave(client);
    const role = msg.role === 'controller' ? 'controller' : msg.role === 'mac' ? 'mac' : 'display';
    let code = normalizeRoom(msg.room);
    if (code.length < 4) {
      if (role !== 'controller') return client.send({ type: 'error', error: 'bad-room' });
      code = this.createCode();
    }
    const room = this._room(code);
    client.id = client.id ?? this.nextId++;
    client.role = role;
    client.room = code;
    client.app = role === 'controller' && !!msg.app; // the Dock app's window
    client.info = role === 'display' ? { w: finite(msg.w, 1, 20000, null), h: finite(msg.h, 1, 20000, null) } : null;
    room.clients.add(client);
    room.lastActive = this.now();
    client.send({
      type: 'joined',
      room: code,
      role,
      id: client.id,
      serverTime: this.now(),
      snapshot: room.snapshot,
    });
    this._presence(room);
    if (role === 'controller' && room.layout) client.send(room.layout);
    if (role === 'mac' && room.mac) client.send(room.mac);
  }

  leave(client) {
    const room = client.room && this.rooms.get(client.room);
    if (!room) return;
    room.clients.delete(client);
    client.room = null;
    room.lastActive = this.now();
    this._presence(room);
  }

  /** How many Dock-app controller windows are connected right now. */
  appWindowCount() {
    let n = 0;
    for (const r of this.rooms.values()) for (const c of r.clients) if (c.role === 'controller' && c.app) n++;
    return n;
  }

  /** Ask Mac prompter windows to close: the ones in one room, or (no code) every one. Returns how many were asked. */
  quitMacs(code = null) {
    let n = 0;
    for (const r of this.rooms.values()) {
      if (code && r.code !== code) continue;
      for (const c of r.clients) if (c.role === 'mac') { c.send({ type: 'quit' }); n++; }
    }
    return n;
  }

  /** How many Mac prompter windows are connected to a room. */
  macCount(code) {
    let n = 0;
    for (const c of this.rooms.get(code)?.clients ?? []) if (c.role === 'mac') n++;
    return n;
  }

  /** Drop empty rooms idle longer than ttl. */
  sweep() {
    const t = this.now();
    for (const [code, r] of this.rooms) {
      if (r.clients.size === 0 && t - r.lastActive > this.ttlMs) this.rooms.delete(code);
    }
  }
}
