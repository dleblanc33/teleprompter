import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDocId, scriptColor, htmlToScript, plainToScript, fetchDocScript, titleFromDisposition, titleFromPage, DocError } from '../server/gdocs.js';
import { parseScript, colorRuns } from '../shared/script.js';
import { ScriptLibrary } from '../server/library.js';
import { startServers } from '../server/index.js';

const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-aa';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tp-gd-'));

// What Google Docs exports (trimmed): a style block with one class per look, paragraphs of spans.
const DOC_HTML = `<html><head><meta content="text/html; charset=UTF-8" http-equiv="content-type"><title>Sunday talk</title><style type="text/css">ol{margin:0;padding:0}.c1{color:#000000;font-weight:400;font-size:11pt}.c2{color:#ff0000;font-weight:700}.c3{color:#0000ff}.c4{color:#ffff00;background-color:#000000}.c5{padding-top:0pt;orphans:2}.title{font-size:26pt}</style></head><body class="c6 doc-content"><p class="c5"><span class="c1">Good morning, </span><span class="c2">everyone</span><span class="c1">. Welcome &amp; hello!</span></p><p class="c5"><span class="c1"></span></p><p class="c5"><span class="c3">Blue speaker line</span><sup><a href="#cmnt1" id="cmnt_ref1">[a]</a></sup></p><h1 class="c5"><span class="c4">A heading</span></h1><p class="c5"><span class="c1">Line one</span><br><span class="c1">line two</span></p><div><p class="c5"><a href="#cmnt_ref1" id="cmnt1">[a]</a><span class="c1">a comment that must not appear</span></p></div></body></html>`;

test('parseDocId: Google Docs links and bare ids only', () => {
  assert.equal(parseDocId(`https://docs.google.com/document/d/${ID}/edit`), ID);
  assert.equal(parseDocId(`https://docs.google.com/document/d/${ID}/edit?tab=t.0#heading=h.x`), ID);
  assert.equal(parseDocId(`https://docs.google.com/document/u/0/d/${ID}/view`), ID);
  assert.equal(parseDocId(`https://docs.google.com/document/d/${ID}`), ID);
  assert.equal(parseDocId(ID), ID);
  assert.equal(parseDocId('https://docs.google.com/spreadsheets/d/' + ID), null, 'a sheet is not a doc');
  assert.equal(parseDocId('http://docs.google.com/document/d/' + ID), null, 'https only');
  assert.equal(parseDocId('https://evil.example/document/d/' + ID), null, 'only docs.google.com');
  assert.equal(parseDocId('https://docs.google.com.evil.example/document/d/' + ID), null);
  assert.equal(parseDocId('https://docs.google.com/document/d/short/edit'), null);
  assert.equal(parseDocId(''), null);
  assert.equal(parseDocId(null), null);
  assert.equal(parseDocId('../../etc/passwd'), null);
});

test('scriptColor: greys are default, dark colours are lightened, near-palette colours get their name', () => {
  assert.equal(scriptColor('#000000'), null);
  assert.equal(scriptColor('#ffffff'), null);
  assert.equal(scriptColor('#666666'), null);
  assert.equal(scriptColor('#ff0000'), 'red');
  assert.equal(scriptColor('#ffff00'), 'yellow');
  assert.equal(scriptColor('#0000ff'), 'blue', 'pure blue is unreadable on black, so it is lightened first');
  assert.match(scriptColor('#8a2be2') + '', /^(purple|#[0-9a-f]{6})$/);
  assert.equal(scriptColor('nonsense'), null);
  assert.equal(scriptColor(undefined), null);
  assert.match(scriptColor('#ff00aa'), /^(pink|#[0-9a-f]{6})$/);
});

test('htmlToScript: paragraphs, colours, entities, line breaks; comments and footnote marks are dropped', () => {
  const { title, text } = htmlToScript(DOC_HTML);
  assert.equal(title, 'Sunday talk');
  assert.equal(text.includes('a comment that must not appear'), false);
  assert.equal(text.includes('[a]'), false);
  const plain = text.replace(/\{[^}]*\}/g, '');
  assert.equal(plain, 'Good morning, everyone. Welcome & hello!\n\nBlue speaker line\n\nA heading\n\nLine one\nline two');
  const runs = colorRuns(text);
  assert.equal(runs.find((r) => r.text === 'everyone').color, 'red');
  assert.equal(runs.find((r) => r.text === 'Blue speaker line').color, 'blue');
  assert.equal(runs.find((r) => r.text === 'A heading').color, 'yellow');
  assert.equal(runs.find((r) => r.text.startsWith('Good morning')).color, null, 'black is the default colour');
  // the prompter reads it as the right words with the right colours
  const p = parseScript(text);
  assert.equal(p.words.find((w) => w.text === 'everyone.' || w.text === 'everyone').color !== null, true);
  assert.equal(p.paragraphs.length, 4);
});

test('htmlToScript: odd input does not throw, and entities decode', () => {
  assert.equal(htmlToScript('').text, '');
  assert.equal(htmlToScript('<p>just &lt;b&gt; &#65;&#x42; &quot;q&quot;&nbsp;x</p>').text, 'just <b> AB "q" x');
  assert.equal(htmlToScript('<html><body><p>one</p><p></p><p></p><p>two</p></body></html>').text, 'one\n\ntwo');
  assert.equal(htmlToScript('<p><span>unclosed').text, 'unclosed');
});

test('plainToScript: BOM, CRLF and runs of blank lines are tidied', () => {
  assert.equal(plainToScript('﻿Hello\r\n\r\n\r\n\r\nWorld  \r\n'), 'Hello\n\nWorld');
});

test('fetchDocScript: reads html, falls back to text, and explains sharing and missing-doc problems', async () => {
  const get = (map) => async (url) => {
    const k = url.includes('format=html') ? 'html' : 'txt';
    const r = map[k];
    if (r instanceof Error) throw r;
    return r;
  };
  const ok = await fetchDocScript(ID, { get: get({ html: { status: 200, url: 'https://docs.google.com/x', body: DOC_HTML }, txt: { status: 500, url: 'https://docs.google.com/x', body: '' } }) });
  assert.equal(ok.title, 'Sunday talk');
  assert.match(ok.text, /\{red\}everyone/);
  // html gives nothing: use the plain text
  const fb = await fetchDocScript(ID, { get: get({ html: { status: 200, url: 'https://docs.google.com/x', body: '<html><body></body></html>' }, txt: { status: 200, url: 'https://docs.google.com/x', body: '﻿Plain body\r\n' } }) });
  assert.equal(fb.text, 'Plain body');
  // not shared: redirected to the sign-in page
  await assert.rejects(fetchDocScript(ID, { get: get({ html: { status: 200, url: 'https://accounts.google.com/ServiceLogin?x', body: '<title>Sign in</title>' } }) }), (e) => e instanceof DocError && e.code === 'not-shared' && /Anyone with the link/.test(e.message));
  await assert.rejects(fetchDocScript(ID, { get: get({ html: { status: 403, url: 'https://docs.google.com/x', body: '' } }) }), (e) => e.code === 'not-shared');
  await assert.rejects(fetchDocScript(ID, { get: get({ html: { status: 404, url: 'https://docs.google.com/x', body: '' } }) }), (e) => e.code === 'not-found');
  await assert.rejects(fetchDocScript(ID, { get: get({ html: { status: 500, url: 'https://docs.google.com/x', body: '' }, txt: { status: 500, url: 'https://docs.google.com/x', body: '' } }) }), (e) => e.code === 'network');
  await assert.rejects(fetchDocScript(ID, { get: get({ html: { status: 200, url: 'https://docs.google.com/x', body: '<body></body>' }, txt: { status: 200, url: 'https://docs.google.com/x', body: '  \r\n ' } }) }), (e) => e.code === 'empty');
});

test('library: linking takes the doc text and keeps the old text in history; unlinking keeps the text', () => {
  const lib = new ScriptLibrary(tmp());
  const a = lib.create({ name: 'Talk', text: 'my own words' });
  const r = lib.applyDocText(a.id, 'doc words v1', { docId: ID, url: 'https://docs.google.com/document/d/' + ID + '/edit', force: true });
  assert.equal(r.changed, true);
  assert.equal(lib.get(a.id).text, 'doc words v1');
  assert.equal(lib.get(a.id).source.docId, ID);
  assert.match(lib.get(a.id).source.docHash, /^[0-9a-f]{40}$/);
  assert.equal(lib.history(a.id)[0].preview, 'my own words');
  assert.equal(lib.list()[0].linked, true);
  assert.equal(lib.list()[0].docUrl, 'https://docs.google.com/document/d/' + ID + '/edit');
  // a brand new, empty script gets no empty history entry
  const b = lib.create({ name: 'New', text: '' });
  lib.applyDocText(b.id, 'first text', { docId: ID, force: true });
  assert.equal(lib.history(b.id).length, 0);
  assert.equal(lib.unlinkDoc(a.id), true);
  assert.equal(lib.get(a.id).text, 'doc words v1');
  assert.equal('source' in lib.get(a.id), false);
  assert.equal(lib.list().find((x) => x.id === a.id).linked, false);
  assert.equal(lib.unlinkDoc('00000000-0000-4000-8000-000000000009'), false);
  assert.throws(() => lib.applyDocText(a.id, 'x'.repeat(500_001), { docId: ID, force: true }), /too large/);
  // the link survives a backup and restore
  lib.applyDocText(a.id, 'linked again', { docId: ID, url: 'u', force: true });
  const other = new ScriptLibrary(tmp());
  other.importBundle(JSON.parse(JSON.stringify(lib.exportAll())));
  assert.equal(other.get(a.id).source.docId, ID);
  assert.equal(other.get(a.id).source.docHash, lib.get(a.id).source.docHash);
});

test('library: edits made and saved in the app are NOT reverted while the doc itself is unchanged', async () => {
  const lib = new ScriptLibrary(tmp());
  const a = lib.create({ name: 'Talk', text: '' });
  lib.applyDocText(a.id, 'doc text one', { docId: ID, force: true });
  // the user edits in the app and saves
  lib.update(a.id, { name: 'Talk', text: 'doc text one, with my own edits' });
  // the doc is unchanged: syncing, again and again, must leave the edits alone
  for (let i = 0; i < 3; i++) {
    const r = lib.applyDocText(a.id, 'doc text one', { docId: ID });
    assert.equal(r.changed, false);
    assert.equal(lib.get(a.id).text, 'doc text one, with my own edits');
  }
  const hBefore = lib.history(a.id).length;
  assert.ok(lib.get(a.id).source.synced > 0, 'the check time is still recorded');
  // now the doc really changes: it takes over, and the user's version stays in history
  await new Promise((r) => setTimeout(r, 3));
  const r2 = lib.applyDocText(a.id, 'doc text two', { docId: ID });
  assert.equal(r2.changed, true);
  assert.equal(lib.get(a.id).text, 'doc text two');
  assert.equal(lib.history(a.id)[0].preview, 'doc text one, with my own edits');
  assert.equal(lib.history(a.id).length, hBefore + 1);
  // syncing the same doc text again does nothing
  assert.equal(lib.applyDocText(a.id, 'doc text two', { docId: ID }).changed, false);
  // linking the same doc again on purpose (force) takes the doc's text, even over local edits
  lib.update(a.id, { name: 'Talk', text: 'edited again' });
  assert.equal(lib.applyDocText(a.id, 'doc text two', { docId: ID, force: true }).changed, true);
  assert.equal(lib.get(a.id).text, 'doc text two');
  // a link made by an older version has no hash: the first sync learns it and leaves the script alone
  const legacy = lib.create({ name: 'Old link', text: 'my saved text' });
  lib._write({ ...lib.get(legacy.id), source: { type: 'gdoc', docId: ID, url: 'u', synced: 1, changed: 1 } });
  const lr = lib.applyDocText(legacy.id, 'whatever the doc says', { docId: ID });
  assert.equal(lr.changed, false);
  assert.equal(lib.get(legacy.id).text, 'my saved text');
  assert.match(lib.get(legacy.id).source.docHash, /^[0-9a-f]{40}$/);
  assert.equal(lib.applyDocText(legacy.id, 'the doc changed later', { docId: ID }).changed, true);
});

test('HTTP: new from a doc, link, sync (changed / unchanged / throttled), unlink, and clear errors', async (t) => {
  let body = { title: 'Sunday talk', text: '{red}Hello{/} world' };
  let calls = 0;
  let fail = null;
  const gdocFetch = async (id) => {
    calls++;
    if (fail) throw fail;
    assert.equal(id, ID);
    return body;
  };
  const s = await startServers({ port: 0, httpsPort: 0, certs: null, dataDir: tmp(), gdocFetch });
  t.after(() => s.close());
  const base = `http://127.0.0.1:${s.port}`;
  const H = { 'X-Requested-With': 'teleprompter', 'Content-Type': 'application/json' };
  const post = (u, b) => fetch(base + u, { method: 'POST', headers: H, body: JSON.stringify(b) });
  const link = `https://docs.google.com/document/d/${ID}/edit`;
  assert.equal((await fetch(base + '/api/gdoc/new', { method: 'POST', body: '{}' })).status, 403, 'needs the header');
  assert.equal((await post('/api/gdoc/new', { url: 'https://example.com/x' })).status, 400, 'not a docs link');
  const made = await (await post('/api/gdoc/new', { url: link })).json();
  assert.equal(made.record.name, 'Sunday talk');
  assert.equal(made.record.text, '{red}Hello{/} world');
  assert.equal(made.record.source.docId, ID);
  const id = made.record.id;
  // sync: unchanged
  let r = await (await post('/api/gdoc/sync', { id })).json();
  assert.equal(r.changed, false);
  // throttled within a few seconds
  const before = calls;
  r = await (await post('/api/gdoc/sync', { id })).json();
  assert.equal(r.throttled, true);
  assert.equal(calls, before);
  // the user edits and saves in the app; the doc is unchanged: a sync (after the polite pause) keeps the edits
  await fetch(base + `/api/scripts/${id}`, { method: 'PUT', headers: H, body: JSON.stringify({ name: 'Sunday talk', text: 'my edits' }) });
  assert.equal((await (await fetch(base + `/api/scripts/${id}`, { headers: H })).json()).text, 'my edits');
  // doc edited, link it freshly to a different script (link is not throttled)
  const plain = await (await fetch(base + '/api/scripts', { method: 'POST', headers: H, body: JSON.stringify({ name: 'Other', text: 'mine' }) })).json();
  body = { title: 'x', text: 'doc v2' };
  const linked = await (await post('/api/gdoc/link', { id: plain.id, url: link })).json();
  assert.equal(linked.changed, true);
  assert.equal(linked.record.text, 'doc v2');
  assert.equal((await post('/api/gdoc/link', { id: '00000000-0000-4000-8000-000000000009', url: link })).status, 404);
  // errors from Google are passed on in plain words
  fail = new DocError('not-shared', 'not shared message');
  const bad = await post('/api/gdoc/link', { id: plain.id, url: link });
  assert.equal(bad.status, 422);
  assert.deepEqual(await bad.json(), { error: 'not shared message', code: 'not-shared' });
  fail = new DocError('network', 'down');
  assert.equal((await post('/api/gdoc/link', { id: plain.id, url: link })).status, 502);
  fail = null;
  // not linked scripts cannot sync; unlink works
  const loose = await (await fetch(base + '/api/scripts', { method: 'POST', headers: H, body: JSON.stringify({ name: 'Loose', text: 'z' }) })).json();
  assert.equal((await post('/api/gdoc/sync', { id: loose.id })).status, 400);
  assert.equal((await post('/api/gdoc/unlink', { id: plain.id })).status, 200);
  assert.equal((await (await fetch(base + `/api/scripts/${plain.id}`, { headers: H })).json()).source, undefined);
});

test('document names: from the download header, from the page title, otherwise "Google Doc"', async () => {
  assert.equal(titleFromDisposition('attachment; filename="Sunday talk.html"; filename*=UTF-8\'\'Sunday%20talk.html'), 'Sunday talk');
  assert.equal(titleFromDisposition('attachment; filename*=UTF-8\'\'Caf%C3%A9%20%26%20Prayer%20%E2%80%94%20Week%201.html'), 'Café & Prayer — Week 1');
  assert.equal(titleFromDisposition('attachment; filename="Plain name.txt"'), 'Plain name');
  assert.equal(titleFromDisposition('attachment; filename=Bare.html'), 'Bare');
  assert.equal(titleFromDisposition(''), '');
  assert.equal(titleFromDisposition(undefined), '');
  assert.equal(titleFromPage('<html><head><title>Easter message - Google Docs</title></head>'), 'Easter message');
  assert.equal(titleFromPage('<title>Q&amp;A – Google Docs</title>'), 'Q&A');
  assert.equal(titleFromPage('<title>Google Docs</title>'), '', 'a generic page title is not a doc name');
  assert.equal(titleFromPage('<title>Sign in</title>'), '');
  assert.equal(titleFromPage(''), '');

  const page = (body, headers = {}) => ({ status: 200, url: 'https://docs.google.com/x', body, headers });
  const body = '<html><body><p><span>Hello there</span></p></body></html>'; // no <title>, as Google sends it
  // 1) the name comes from the download header
  let r = await fetchDocScript(ID, { get: async (u) => page(body, { 'content-disposition': 'attachment; filename="My sermon.html"' }) });
  assert.equal(r.title, 'My sermon');
  // 2) no header: ask the doc's own page
  const calls = [];
  r = await fetchDocScript(ID, { get: async (u) => { calls.push(u); return u.includes('/edit') ? page('<title>Welcome script - Google Docs</title>') : page(body); } });
  assert.equal(r.title, 'Welcome script');
  assert.equal(calls.some((u) => u.endsWith('/edit')), true);
  // 3) nothing at all: the old default
  r = await fetchDocScript(ID, { get: async (u) => (u.includes('/edit') ? { status: 404, url: u, body: '' } : page(body)) });
  assert.equal(r.title, 'Google Doc');
  r = await fetchDocScript(ID, { get: async (u) => { if (u.includes('/edit')) throw new Error('offline'); return page(body); } });
  assert.equal(r.title, 'Google Doc');
  // the <title> inside the export wins, and the page is then not asked for
  const asked = [];
  r = await fetchDocScript(ID, { get: async (u) => { asked.push(u); return page('<html><head><title>From the html</title></head><body><p>Text</p></body></html>'); } });
  assert.equal(r.title, 'From the html');
  assert.equal(asked.length, 1);
});
