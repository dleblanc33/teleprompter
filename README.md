# ScreenCue Prompter

A web teleprompter in two parts, served by one small Node app:

- **`/display`**: full-screen, black-and-white prompter for an iPad in a teleprompter rig. You never touch it after the first tap.
- **`/control`**: the controller, in Chrome on your computer. Script editor, playback, settings, live preview, voice tracking.

They pair with a short **room code** and stay in sync over WebSockets.

## Run it

Requires Node 20 or newer.

```bash
npm install
npm start
```

The server prints two addresses:

```
Controller (this computer):  http://localhost:3000/control
iPad display:                http://192.168.1.20:3000/display
```

It works with no internet; the computer and iPad only need to be on the same Wi-Fi network.

### Turn on HTTPS (recommended, one time)

Safari only allows the **Screen Wake Lock** API on HTTPS pages, and wake lock is what keeps the iPad awake. To serve HTTPS on your LAN:

```bash
brew install mkcert      # macOS; see scripts/cert.js output for other systems
npm run cert
npm start
```

`npm run cert` creates `cert.pem` and `key.pem` in a `certs` folder inside the shared data folder (`~/Library/Application Support/ScreenCue Prompter/` on a Mac, next to your saved scripts), so every copy of the app on that computer finds them. It covers your computer's LAN addresses, and prints the one-time steps to make the iPad trust the certificate (AirDrop the mkcert root certificate to the iPad, install it, then turn on full trust under Settings → General → About → Certificate Trust Settings). When a certificate is found the server also listens on HTTPS port 3443 and prints an `https://…:3443/display` address.

Without HTTPS everything still works. The display falls back to a best-effort hidden-video trick to stay awake, but set **Auto-Lock to Never** on the iPad to be safe. If your computer's IP changes (new network), re-run `npm run cert`.

Keep using `http://localhost:3000/control` for the controller. Chrome treats localhost as secure, so the microphone works.

Environment variables: `PORT` (default 3000), `HTTPS_PORT` (3443), `HOST` (0.0.0.0), `CERT_DIR` (overrides where the certificate is read and written). The server also still reads a `certs/` folder inside the project.

## Connect a display to the computer

1. Open the controller. The **Connect a display** box shows a QR code and the display address, both with the room code included. The QR changes whenever the room code changes.
2. On the iPad, scan the QR code with the camera (or type the address into Safari). The status line should say "Connected".
3. Tap **Tap to start**. This enters full screen and requests wake lock. It is the only touch the iPad needs.
4. The controller shows "1 display" and the preview takes the iPad's exact screen size, so line wrapping matches.

You can pair several displays to the same room; they all follow the controller. If you open `/display` without a room code, type the code on the start screen once. It is remembered.

### Add to the Home Screen (optional)

In Safari: Share → **Add to Home Screen**. The icon opens the display full screen with no Safari chrome, and the app remembers your room code (the controller's code is stable, so you only do this once).

## Using the controller

| Control | What it does |
|---|---|
| Script box | Type or paste a script (a plain text file can be loaded from the **⋯** menu in the Scripts popup, **Import text file**). Blank lines separate paragraphs. `[Bracketed text]` shows dimmed and is skipped by voice tracking. |
| Play, Top, ◀ ¶ / ¶ ▶ | Start/pause, jump to top, back/forward a paragraph |
| Countdown | Optional 3/5/10 s countdown (shown on the iPad too) before each start from paused |
| Speed | Words per minute |
| Font size, line height, margins, reading position | Applied live to the iPad |
| Mirror horizontal / Flip vertical | For teleprompter glass |
| Reading-line marker | Subtle arrow and line at the reading position (off by default) |
| Dim around reading line | A slider (0 to 90%, default 40%) that darkens the script above and below the reading line, keeping a clear band around it with a soft edge, so your eyes are drawn to where you should be reading. 0% turns it off |
| Preview | Exactly what the iPad shows; the bar underneath is your place in the script (click to jump) |

### Dock app (macOS)

`ScreenCue Prompter.app` starts the server and opens the controller in its own Chrome window (no tabs or address bar). Quitting the app closes that Chrome window and stops the server. Build it once in the project folder with:

```bash
bash scripts/build-app.sh
```

Then drag `ScreenCue Prompter.app` to the Dock. Keep it inside the project folder, because it finds the server next to itself. The zip package already includes a built copy. The first time macOS may block it: see "If macOS blocks the app" below. If the project is in Documents, macOS asks once to let the app access the Documents folder; allow it. If a server is already running (for example from `npm start`), the app reuses it and leaves it running when you quit. Clicking the Dock icon again raises the existing window instead of opening another. To find that window, macOS asks once to let Teleprompter control Google Chrome; allow it (if you decline, it brings Chrome forward instead and still never opens a duplicate; quitting then leaves the window open for you to close). The window opens filling the usable part of the screen (below the menu bar, above the Dock, not full screen) the first time, then remembers its size and position for next time; the saved bounds live in `window.json` in the data folder below. Chrome keeps this window's saved data per address, so the first launch may show a new room code; scan the QR code again. Problems are logged in `~/Library/Logs/Teleprompter.log`.

**Changing the icon:** replace `public/icons/app-icon-1024.png` with your own 1024×1024 PNG (leave a margin around the artwork, as macOS icons do), then run `bash scripts/build-app.sh`. The Dock may keep showing the old icon until you re-add the app or restart the Dock. `npm run icons` redraws the built-in design, and also refreshes the iPad Home Screen and web icons.

### Share it as a disk image (DMG)

`bash scripts/package-dmg.sh` builds `dist/ScreenCue-Prompter-<version>-mac-arm64.dmg` for Apple Silicon Macs. It holds one self-contained `ScreenCue Prompter.app` (the server, Node and libraries are inside it, so there is nothing else to install except Google Chrome) and an Applications shortcut, with the install steps drawn on the window. Whoever receives it drags the app to Applications and opens it. Because the app is not signed with an Apple Developer ID, macOS blocks it the first time (see "If macOS blocks the app" below). On first launch the app explains each macOS question before it appears (control Chrome, accept network connections, microphone) and checks that Chrome is installed. Laying out the disk image window uses Finder, so macOS asks the person building it to allow that once.

The controller also checks quietly when it opens (at most once every 6 hours) and shows a yellow dot on the **⋯** menu button when a newer version exists; it never shows an error for that background check. Copies installed from a DMG are not git checkouts, so **Check for updates** looks at this repository's public **Releases** page. When a newer version is published and the app sits in a folder you can write to (normally Applications), **Update now** downloads the installer, checks it against GitHub's SHA-256 checksum and its code signature, then the app quits, swaps itself in and reopens, with no dragging. Your scripts and settings live outside the app, so they are kept. Because the app is ad-hoc signed, macOS may ask again to let it control Chrome after an update. If the checksum is missing or the app cannot replace itself, the menu shows a download link instead. Nothing about the user or the computer is sent. To publish a version: bump `package.json`, roll it out, then `gh release create vX.Y.Z dist/ScreenCue-Prompter-X.Y.Z-mac-arm64.dmg dist/ScreenCue-Prompter.dmg`. Problems are logged in `~/Library/Logs/ScreenCue-Prompter-update.log`. Versions before 1.11.0 do not have the installer, so the first move to 1.11.0 is the usual drag to Applications.

### If macOS blocks the app

The app is not signed with a paid Apple Developer ID, so on first launch macOS says it cannot verify it. On macOS 15 and newer, right-click then Open no longer gets past this. Use either:

1. **System Settings:** try to open the app once, click Done, then open System Settings, Privacy & Security, scroll to **Security** and click **Open Anyway** (enter your password). The DMG has a page, "Click here if macOS blocks the app", with a button that opens Privacy & Security.
2. **Terminal (no warning at all):** files downloaded by `curl` are not marked as downloaded from the internet, so macOS has nothing to block. Paste this and press Return; it installs the newest version into Applications and opens it:

```bash
curl -fsSL https://raw.githubusercontent.com/dleblanc33/teleprompter/main/scripts/install.sh | bash
```

Updates from inside the app never trigger the block. Each release also carries a copy of the installer named `ScreenCue-Prompter.dmg`, so `https://github.com/dleblanc33/teleprompter/releases/latest/download/ScreenCue-Prompter.dmg` always downloads the newest one (the install script uses it). `bash scripts/package-dmg.sh` writes both copies in `dist/`; attach both when publishing.

### Saved scripts

Press **Scripts** above the script box to open a popup of your saved scripts. The first time the app runs on a computer with no saved scripts, it adds one called **Welcome**: a two-minute script to read aloud that walks through voice tracking, colors, the controls and the Solo Mode. It is an ordinary script, so edit or delete it freely; it is not added again. Folders can be nested: click a folder to go inside it, use the trail at the top (All scripts › Sermons › 2026) to go back, and **+ Folder** (next to the trail) to make one. Deep folders show the last two in the trail with a **…** that lists the ones in between. A folder's ⋯ menu has **Delete**: an empty folder goes straight away, but a folder with scripts or folders in it asks you to type DELETE first, and then deletes everything inside it permanently (no undo; if the script you have open was in it, its text stays in the editor as an unsaved script). Click a script to open it (there is no Open button). To move something, drag a script or folder onto a folder (or onto a name in the trail at the top to move it back up). The **⋯** on each row renames, moves (to any folder, if you prefer a list) or deletes it; a folder can be renamed, moved, or deleted once it is empty. At the bottom, type a name and press **Save** (the popup closes once it is saved) to keep the current script (a new script lands in the folder you are looking at), or **Save as new** to keep the original and save a copy (the copy becomes the open script and the popup closes). To rename the open script, double-click its name next to the New button, type a new name and press Enter (Esc cancels); on an unnamed script that names and saves it. **New** (next to Scripts, and **New script** in the popup) starts a blank script; if the current one has unsaved changes it asks whether to save it first. The **Search** box at the top of the popup looks in every folder, in names and in the text, and highlights what it found. **History** (next to the word count, and in each row's ⋯ menu) lists the earlier versions of a script: each time you save a changed script, the version it replaces is kept (the last 20). Click a version to read it, or **Restore** to load it into the editor (press Save to keep it). The **⋯** menu at the top of the popup has **Export all scripts (backup)**, which saves one backup file with every script, folder and earlier version; **Import text file (.txt)…**, which loads a plain text file into the script box as the current script (not a backup), and **Import from backup…**, which adds a backup file's scripts back (nothing is overwritten: an identical script is skipped, and one that differs comes in as a copy marked "(imported)"). Keep an exported file somewhere safe, such as iCloud Drive. A dot (•) after the script's name means it has unsaved changes. `Cmd/Ctrl+S` saves too. Saved scripts live on the computer running the server, in `~/Library/Application Support/ScreenCue Prompter/scripts` on a Mac (`%APPDATA%\ScreenCue Prompter` on Windows, `~/.teleprompter` elsewhere; set `TP_DATA_DIR` to change it). That folder is outside the project, so updating or replacing the app never touches your scripts. They are only available from the controller on that same computer. To move them to another computer, copy that folder.

### Google Docs (a script linked to a doc)

Write in Google Docs and bring the text into the teleprompter when you are ready. In the doc, choose **Share** and set General access to **Anyone with the link** (Viewer), then copy its address. In the Scripts popup press **From Google Doc** and paste it: a new script is made from the doc and named after it (from Google's download header, or the doc's page title; "Google Doc" only if neither is available), saved in the folder you are viewing. Double-click the name to change it. The Google Doc dialog also lists docs you have linked before, by name, so you can pick one instead of pasting its link. To link a script you already have, use that script's ⋯ menu, **Link to Google Doc…** (its current text stays in History).

A linked script shows **Google Doc · last synced …** next to its name (click it to open the doc). **It only checks the doc when you press Sync now**; it never syncs by itself. Sync now brings in the doc's text only when the doc itself has changed since the last sync: it replaces the script's text with the doc's, and the text it replaces is kept in History. If the doc has not changed, nothing happens and any edits you made here and saved are left alone. If you press it while the script is playing or voice tracking is on, the change waits until you pause, so the words never change under a speaker who is reading. If you have unsaved edits in the editor, it asks whether to use the doc's version or keep yours. Edits made in the app are replaced the next time the doc changes and you press Sync now, so write in the doc. Colors carry across: text you color in Google Docs becomes the same color on the prompter (very dark colors are lightened to stay readable on black; black text stays the normal color). Headings, lists and paragraphs become script paragraphs; comments and footnote marks are left out. **Unlink from Google Doc** (⋯ menu) removes the link and keeps the text. Only the document's id is sent to Google (the app downloads the doc's export address, nothing else), and the doc has to be readable by anyone with the link. Private documents are not supported.

### Coloring parts of the script (e.g. one color per speaker)

The script box shows the words in their colors, as the display will. Tick **Show code** (top right of the box) to see and edit the color code itself, like `{yellow}...{/}`; it is the same text either way, and your cursor stays where it was when you switch. Use the **Color** buttons above the script box: with text selected, the selection becomes that color (the selection stays, so you can pick another). With nothing selected, the color is for what you type next, right where the cursor is: pick a color, then type, and the new words come out in it. The last button, a circle with a line through it, means no color: it works the same way (it removes the color from the selection, or makes what you type next plain). The button for the color at the cursor is outlined. Moving the cursor drops a color you picked but did not use yet. **Undo** and **Redo** (`Cmd/Ctrl+Z` and `Shift+Cmd+Z`) step back and forward through typing and color changes; the cursor lands where the change was (nothing gets selected).

The buttons write simple tags into the script, which you can also type by hand: `{yellow}Host line.{/}` and `{cyan}Guest line.{/}`. A tag applies until the next tag, `{/}` returns to white, and `{#ff8800}` style hex colors work. Colors: yellow, cyan, green, orange, pink, red, blue, purple. The tags never show on the iPad and don't affect word counts or voice tracking.

Keyboard: `Space` play/pause · `↑`/`↓` speed (Shift = bigger steps) · `←`/`→` or `Page Up`/`Page Down` (presentation clickers) paragraph · `Home` or `Enter` top · `V` voice. Shortcuts are ignored while you type in the script box. The script and settings are saved in this browser automatically.

### Solo Mode (record on your computer)

Solo Mode puts a teleprompter underneath your camera for recording videos on your computer. Press the person button at the top right of the controller (**Solo Mode**). A small window (340 px wide, three lines high) opens with your script at the top center of the screen, directly under the menu bar and so right under the camera, and voice tracking turns on so it follows you as you speak. The window has no title bar and stays on top of every app (Photo Booth, QuickTime, Zoom, full-screen apps too). Drag it anywhere to move it; it opens in the same place next time, and the control bar has a button that puts it back under the camera. With an external screen connected it opens on the built-in screen, where the camera is. Press the person button again (or `Esc` in the window) to close it; it also closes when the server stops.

That window is a tiny native Mac app, `ScreenCue Mac Prompter.app`, in the `helper` folder next to the server (inside the app for a DMG install). The server starts it; you never open it yourself. `bash scripts/build-app.sh` builds it along with the Dock app, or `bash scripts/build-helper.sh` on its own (needs the Swift compiler from Xcode or the Command Line Tools; the source is `native/MacPrompter.swift`). In a copy without it (not a Mac, or not built), the button opens Chrome's floating window instead: also always on top, but Chrome decides where it opens (the lower right, every time) and shows its own title bar, so you drag it up under the camera.

The camera never sees it; a screen recording of the display would.

All lines are the same size; the line you are reading is bright and the lines around it are dimmed, and your script colors show. Pointing at the window shows a small control bar that fades out again: the mic (voice tracking on / off), back to the beginning of the script (the arrow up to a line), A− / A+ for the text size (remembered), move the window back under the camera (the center mark), and close. With voice tracking off the bar also has play / pause and the speed. Click a line to jump to it. Keys: `Space` play/pause · `V` voice · `↑`/`↓` speed · `Home` top · `Esc` close. It shows the same script and position as the iPad (and the iPad is not changed by anything you do here), so you can use both at once. The controller window has to stay open (it can be behind other windows); it is what listens to your voice.

The **⋯** menu also shows the version and has **Check for updates**; a yellow dot on **⋯** means an update is ready.

## Voice tracking

The voice panel shows which microphone is in use next to "Mic" (once Chrome has been allowed to use the microphone, it shows even with voice tracking off). Chrome's speech recognizer listens to the microphone Chrome has selected: change it in `chrome://settings/content/microphone` or the Mac's System Settings, Sound, Input (an audio interface works, and can be shared with Logic). The **Change…** button next to the name opens that Chrome setting for you (Chrome will not follow a link to a chrome:// page, so the app asks the Mac to open it). The app cannot choose a different microphone for the recognizer itself.

Turn on **Follow my voice** (Chrome only; uses the Web Speech API, which sends audio to Google's speech service, so it needs internet even though the rest of the app does not).

- It matches what it hears against a window just ahead of your position, tolerating skipped words, small wording changes and short ad-libs.
- Small moves are cheap; big jumps need strong evidence (several matching content words). Single common words never move it.
- The recognizer reports your position a moment after you speak, so the prompter aims a few words ahead of the reported word and keeps scrolling at your measured pace between reports, then smoothly corrects at the next one. If you pause (no reports for about a second) it stops and holds still. The **Lead** slider in the voice panel sets how many words the text runs ahead of your voice: raise it if the text trails you, lower it if it gets ahead. It is remembered. If you go off script it waits, widening its search the longer you are away, and catches up when you return to the script.
- The controller shows what it hears, where it thinks you are (highlighted word), a confidence meter and the recognizer state. If Chrome's recognizer stops on its own, it restarts automatically.
- **Manual controls always win.** Play/pause, speed, top, paragraph jumps and clicking the progress bar turn voice tracking off immediately and take over from the current spot. Turn it back on any time (switch or `V`) and it resumes from where you are.

**Microphone note:** Chrome's recognizer always uses the system default input. A page cannot choose a different device for it, so there is no in-app picker. The panel shows the default mic's name and a live level meter; change the input in macOS Sound settings. Use a lavalier or headset mic close to the speaker, since recognition quality depends on it far more than anything else. If you use an external mic with the iPad (for example a recording), that has no effect on voice tracking, which listens through the computer.

## iPad setup tips

- **Auto-Lock → Never** (Settings → Display & Brightness) during use. Wake lock does this while the page is open, but this is the safety net.
- **Guided Access** (Settings → Accessibility → Guided Access) stops accidental touches and exits: triple-click the top/Home button on the display page, tap Start. With Guided Access on, the display ignores all touches.
- Turn on **Do Not Disturb** so notifications do not appear over the text.
- Lock rotation or set the orientation you want before tapping Tap to start.
- **Full screen:** pinch two fingers together on the display to leave full screen. To go back in, tap anywhere on the display (or the "Tap anywhere to go full screen" button): Safari only allows entering full screen from a one-finger tap, never from a pinch. A swipe down from the top edge also leaves full screen; that is Safari's own gesture and a web page cannot turn it off. In Home Screen mode there is no full-screen state to leave.
- **Scrolling with a finger:** with "Touch scrolling on iPad" on, drag the text, or flick it and it glides a little. **Touch scroll speed** sets how far the text moves per bit of finger movement (1 follows your finger exactly). Safari leaves full screen when a swipe down starts at the very top edge, and a web page cannot prevent that; if you touch the iPad while presenting, add the display to the Home Screen, where it cannot happen.
- Raise brightness to maximum for teleprompter glass.
- Keep the iPad plugged in.

## Deploy to the internet (optional)

The same app runs on any host that supports Node and long-lived WebSockets (Fly.io, Render, Railway, a VPS). Do not use serverless-only hosts such as Vercel or Netlify. Set `PORT` if the host requires it; the host's TLS provides HTTPS, so no `certs/` are needed. Note that anyone who knows a room code can control that room; there is no password. Rooms live in server memory and are discarded after 24 hours idle; the controller republishes the script whenever it connects.

## How it works

- **Authoritative state** lives in the controller; the server stores the latest snapshot per room so a display that reconnects catches up immediately.
- **Position** is a fractional word index, so devices with different layouts agree. The controller sends `{playing, wpm, pos, t}` only when something changes, plus a periodic sync; `t` is stamped by the server and every device converts with a ping/pong clock-offset estimate.
- **Smooth scrolling:** the display animates with `requestAnimationFrame` and `transform: translate3d` (no native scrolling, so no scroll bars). Each frame advances by the playback velocity and decays any error toward the latest model exponentially, so drift corrections and jumps glide.
- **Reconnects:** both pages reconnect with back-off, detect dead sockets via heartbeat, and reconnect immediately when the page wakes.

## Tests

```bash
npm test
```

Covers the timing/clock-sync math, script parsing, the fuzzy matcher (skips, ad-libs, recognizer errors, weak matches not jumping, off-script recovery, confidence), room logic, and an end-to-end WebSocket test against the real server.

## Layout

```
server/    index.js (HTTP/HTTPS + WebSocket), rooms.js (room logic)
shared/    script.js, timing.js, matcher.js, settings.js (used by browser and tests)
public/    display/, control/, lib/ (prompter renderer, connection), icons/
scripts/   cert.js (mkcert helper), make-icons.js
test/      node:test suites
```

## Known limits

- Not tested on a physical iPad in this build; the iPad-specific behavior (Fullscreen API, wake lock, Home Screen mode, the no-HTTPS wake fallback) follows Safari's documented behavior and needs a real-device check. On iPadOS the Fullscreen API may be unavailable for some pages; the Home Screen app is the reliable full-screen route.
- Voice tracking quality depends on Chrome's recognizer. Numbers ("20" vs "twenty") and homophones can read as mismatches, which the matcher tolerates but cannot fix.
