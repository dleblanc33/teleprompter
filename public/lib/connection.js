// WebSocket client with auto-reconnect, heartbeat and server-clock sync.
import { ClockSync } from '/shared/timing.js';

export class Connection {
  /**
   * @param {{role:'controller'|'display', room?:string, joinExtra?:()=>object}} opts
   */
  constructor({ role, room = '', joinExtra = () => ({}) }) {
    this.role = role;
    this.room = room;
    this.joinExtra = joinExtra;
    this.clock = new ClockSync();
    this.status = 'connecting'; // connecting | open | closed
    this.handlers = new Map();
    this.attempt = 0;
    this.ws = null;
    this.lastPong = 0;
    this._timers = new Set();
    this._connect();
    // Come back quickly when the page wakes (iPad un-sleeps, laptop lid opens).
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && (!this.ws || this.ws.readyState > 1)) this._reconnectNow();
    });
    window.addEventListener('online', () => this._reconnectNow());
    setInterval(() => this._heartbeat(), 2000);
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
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  /** Switch rooms on the live socket. */
  join(room) {
    this.room = room;
    this._sendJoin();
  }

  _sendJoin() {
    this.send({ type: 'join', role: this.role, room: this.room, ...this.joinExtra() });
  }

  _setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this._emit('status', s);
  }

  _connect() {
    clearTimeout(this._retry);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let ws;
    try {
      ws = new WebSocket(`${proto}://${location.host}/ws`);
    } catch {
      return this._scheduleRetry();
    }
    this.ws = ws;
    this._setStatus('connecting');
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.lastPong = performance.now();
      this._sendJoin();
      // quick burst of pings for an initial clock estimate
      for (let i = 0; i < 4; i++) setTimeout(() => this._ping(), i * 120);
    };
    ws.onmessage = (ev) => {
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.type === 'pong') {
        this.lastPong = performance.now();
        this.clock.addSample(m.c, m.s, Date.now());
        this._emit('clock', this.clock);
        return;
      }
      if (m.type === 'joined') {
        this.room = m.room;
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
    this._ping();
    // No pong for a while => the socket is dead but the browser hasn't noticed.
    if (performance.now() - this.lastPong > 7000) this.ws.close();
  }

  _scheduleRetry() {
    clearTimeout(this._retry);
    const delay = Math.min(4000, 400 * 1.6 ** this.attempt++) * (0.8 + Math.random() * 0.4);
    this._retry = setTimeout(() => this._connect(), delay);
  }

  _reconnectNow() {
    clearTimeout(this._retry);
    if (this.ws && this.ws.readyState <= 1) return;
    this.attempt = 0;
    this._connect();
  }
}
