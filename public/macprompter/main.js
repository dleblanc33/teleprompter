// The page inside the Mac prompter's native window (native/MacPrompter.swift): the script in a small borderless window
// under the Mac's camera. It joins the controller's room, follows its playback, and sends its buttons and keys back
// to the controller, which stays in charge (voice tracking runs there).
import { Connection } from '/lib/connection.js';
import { MacView } from '/control/macprompter.js';

const room = String(new URLSearchParams(location.search).get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const native = window.webkit?.messageHandlers?.sc || null; // only inside the native window
const tell = (action) => { try { native?.postMessage({ action }); } catch { /* not in the native window */ } };
const quit = () => { if (native) tell('quit'); else window.close(); };

const conn = new Connection({ role: 'mac', room });
const cmd = (action, value) => conn.send({ type: 'cmd', action, value });
const view = new MacView({
  win: window,
  clock: { serverNow: () => conn.serverNow() },
  native: !!native,
  hooks: {
    onTogglePlay: () => cmd('play'),
    onToggleVoice: () => cmd('voice'),
    onSpeed: (d) => cmd('speed', d),
    onSeek: (pos) => cmd('seek', pos),
    onClose: quit,
    onHome: () => tell('recenter'),
  },
});

let lost = null; // the server went away: wait a little (it may be restarting after an update), then close
conn
  .on('status', (s) => {
    if (s === 'open') { clearTimeout(lost); lost = null; }
    else if (!lost) lost = setTimeout(quit, 20000);
  })
  .on('joined', (m) => {
    const s = m.snapshot;
    view.setContent(s.script);
    if (s.playback) view.setModel({ ...s.playback, ease: 0 }); // snap on (re)join
    view.setCountdown(s.countdown);
  })
  .on('error', () => view.setHint('This window has no room code. Open it from the controller with the person button at the top right.'))
  .on('state', (m) => { if (typeof m.script === 'string') view.setContent(m.script); })
  .on('playback', (m) => view.setModel(m))
  .on('countdown', (m) => view.setCountdown(m.n))
  .on('mac', (m) => view.setVoice(m.voice))
  .on('quit', quit);
