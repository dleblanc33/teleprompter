# ScreenCue Prompter, online

The version at https://lxblanc.com/teleprompter, for using the prompter without installing anything. The Mac app is the main one; this page links to it.

It is built from the Mac app's own files (`../public`, `../shared`, and the room and library code in `../server`), so a change there reaches both.
Nothing outside this folder is changed for it. `build.mjs` lists every difference in the pages, and stops with a message if one no longer fits.

    npm install
    npm run dev       # http://localhost:8799/teleprompter/
    npm test
    npm run deploy

## What is different from the Mac app

- **Rooms** (`src/room.js`): each code is a Cloudflare Durable Object. Codes have 8 characters. The first controller to use a code owns it, with a key kept in that browser; displays can only follow. An idle room sleeps.
- **Scripts** (`web/browser-library.js`) are saved in the visitor's browser, with the same folders, history, search and backups. There are no accounts.
- **What the server keeps:** the script being shown, its settings and position, so a display can reconnect. It is deleted an hour after everyone has left the room.
- **Left out:** Google Docs linking, updates, and Solo Mode's own window (Solo Mode uses Chrome's floating window instead).

## Addresses

This Worker takes `lxblanc.com/teleprompter` and `lxblanc.com/teleprompter/*` through Worker routes. The homepage belongs to the Cloudflare Pages project
`lxblanc`, so **this Worker must never claim `lxblanc.com` as a custom domain**. `/teleprompter/mac` goes to the latest Mac download.
