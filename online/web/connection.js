// Online version of public/lib/connection.js: the same class, talking to a room on the internet.
//  - Every room has its own address, so changing rooms opens a new connection.
//  - A controller proves a room is its own with a key kept in this browser.
//  - The heartbeat is a plain "ping" that the server answers without waking the room.
import { ClockSync } from '/shared/timing.js';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;
export function newCode() {
  let c = '';
  while (c.length < CODE_LENGTH) {
    const n = crypto.getRandomValues(new Uint8Array(1))[0];
    if (n < 248) c += ALPHABET[n % 31];
  }
  return c;
}
const valid = (c) => c.length === CODE_LENGTH && [...c].every((x) => ALPHABET.includes(x));

const KEY = 'tp.online.key';
let memoryKey = null;
function ownerKey() {
  try { memoryKey = localStorage.getItem(KEY) || memoryKey; } catch { /* private mode */ }
  if (!/^[0-9a-f]{32}$/.test(memoryKey || '')) {
    memoryKey = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    try { localStorage.setItem(KEY, memoryKey); } catch { /* private mode: good until the page closes */ }
  }
  return memoryKey;
}

export class Connection {
  constructor({ role, room = '', joinExtra = () => ({}) }) {
    this.role = role;
    this.room = role === 'controller' && !valid(room) ? newCode() : room;
    this.joinExtra = joinExtra;
    this.clock = new ClockSync();
    this.status = 'connecting'; // connecting | open | closed
    this.handlers = new Map();
    this.attempt = 0;
    this.ws = null;
    this.lastPong = 0;
    setTimeout(() => this._connect(), 0); // after the page has added its handlers
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this._reconnectNow(); });
    window.addEventListener('online', () => this._reconnectNow());
    setInterval(() => this._heartbeat(), 4000);
    setInterval(() => this._ping(), 5 * 60 * 1000); // keep the clocks together through a long session
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
    return this;
  }
  _emit(type, data) {
    for (const fn of this.handlers.get(type) ?? []) fn(data);
  }

  serverNow() {
    return this.clock.now();
  }

  send(msg) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  /** Change rooms. A code that is not complete yet is ignored (the display's box calls this on every key). */
  join(room) {
    if (!valid(room)) {
      if (this.role === 'controller') this._emit('refused', { reason: 'bad-code', room: this.room });
      return;
    }
    if (room === this.room && this.ws && this.ws.readyState <= 1) return;
    this.previous = this.room;
    this.room = room;
    const old = this.ws;
    this.ws = null;
    old?.close();
    this.attempt = 0;
    this._connect();
  }

  _setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this._emit('status', s);
  }

  _connect() {
    clearTimeout(this._retry);
    if (!valid(this.room)) return this._emit('error', { type: 'error', error: 'bad-room' });
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let ws;
    try {
      ws = new WebSocket(`${proto}://${location.host}/teleprompter/ws?room=${this.room}`);
    } catch {
      return this._scheduleRetry();
    }
    this.ws = ws;
    this._setStatus('connecting');
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastPong = performance.now();
      this.send({ type: 'join', role: this.role, ...(this.role === 'controller' ? { key: ownerKey() } : {}), ...this.joinExtra() });
      for (let i = 0; i < 4; i++) setTimeout(() => this._ping(), i * 120);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      if (ev.data === 'pong') { this.lastPong = performance.now(); return; }
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'pong') {
        this.lastPong = performance.now();
        this.clock.addSample(m.c, m.s, Date.now());
        this._emit('clock', this.clock);
        return;
      }
      if (m.type === 'error' && m.error === 'not-owner') {
        // Someone else's room. Go back to ours, or to a new one.
        const taken = this.room;
        const back = this.previous && this.previous !== taken ? this.previous : newCode();
        this.previous = null;
        this._emit('refused', { reason: 'taken', room: back });
        return this.join(back);
      }
      if (m.type === 'joined') {
        this.attempt = 0;
        this.previous = null;
        this._setStatus('open');
      }
      this._emit(m.type, m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this._setStatus('closed');
      this._scheduleRetry();
    };
    ws.onerror = () => {};
  }

  _ping() {
    this.send({ type: 'ping', c: Date.now() });
  }

  _heartbeat() {
    if (!this.ws || this.ws.readyState !== 1) return;
    // No answer for a while: the connection is dead but the browser has not noticed.
    if (performance.now() - this.lastPong > 13000 && !document.hidden) {
      const ws = this.ws;
      this.ws = null;
      ws.close();
      this._setStatus('closed');
      return this._scheduleRetry();
    }
    this.ws.send('ping');
  }

  _scheduleRetry() {
    clearTimeout(this._retry);
    const delay = Math.min(8000, 400 * 1.6 ** this.attempt++) * (0.8 + Math.random() * 0.4);
    this._retry = setTimeout(() => this._connect(), delay);
  }

  _reconnectNow() {
    if (this.ws && this.ws.readyState <= 1) return;
    clearTimeout(this._retry);
    this.attempt = 0;
    this._connect();
  }
}
