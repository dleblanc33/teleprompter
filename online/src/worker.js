// The online version of ScreenCue Prompter, at lxblanc.com/teleprompter. Serves the pages, and connects a controller with
// its displays. Each room code is one Durable Object (room.js).
import { ROOM_CODE } from './code.js';
export { Room } from './room.js';

const BASE = '/teleprompter';
const RELEASES = 'https://github.com/dleblanc33/teleprompter/releases/latest';
const PAGES = { '/': '/control/index.html', '/control': '/control/index.html', '/control/': '/control/index.html', '/display': '/display/index.html', '/display/': '/display/index.html' };

const text = (status, body) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === BASE) return Response.redirect(`${u.origin}${BASE}/${u.search}`, 302);
    if (!u.pathname.startsWith(`${BASE}/`)) return text(404, 'Not found');
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol === 'http:' && !local) return Response.redirect(`https://${u.host}${u.pathname}${u.search}`, 301);
    const path = u.pathname.slice(BASE.length);

    if (path === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return text(426, 'Expected a WebSocket');
      // Only our own pages may connect.
      const origin = req.headers.get('Origin');
      if (!origin || !URL.canParse(origin) || new URL(origin).host !== u.host) return text(403, 'Not allowed');
      const code = u.searchParams.get('room') || '';
      if (!ROOM_CODE.test(code)) return text(400, 'Bad room code');
      return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return text(405, 'Method not allowed');
    if (path === '/mac') return Response.redirect(RELEASES, 302);
    if (path === '/manifest.webmanifest') return manifest(u.searchParams.get('room') || '');

    const res = await env.ASSETS.fetch(new Request(`${u.origin}${BASE}${PAGES[path] || path}`, { method: req.method, headers: req.headers }));
    const out = new Response(res.body, res);
    out.headers.set('Cache-Control', 'no-cache');
    out.headers.set('X-Content-Type-Options', 'nosniff');
    out.headers.set('Referrer-Policy', 'same-origin');
    out.headers.set('Content-Security-Policy', "frame-ancestors 'none'");
    return out;
  },
};

/** Added to the Home Screen, the display opens in its own room with nothing to type. */
function manifest(room) {
  return Response.json({
    name: 'ScreenCue Prompter Display',
    short_name: 'Prompter',
    start_url: `${BASE}/display${ROOM_CODE.test(room) ? `?room=${room}` : ''}`,
    scope: `${BASE}/`,
    display: 'fullscreen',
    background_color: '#000000',
    theme_color: '#000000',
    icons: [192, 512].map((n) => ({ src: `${BASE}/icons/icon-${n}.png`, sizes: `${n}x${n}`, type: 'image/png' })),
  }, { headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache' } });
}
