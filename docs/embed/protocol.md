# Velm embed protocol (version 1)

The contract between a host application (Open Bot Code) and the Velm web client running in an
iframe. The Velm half is `web/embed.js` (both sides of the handshake) and `web/shell.js` (the
library and board tabs). Owner: VA. Readers: VC (`velm-host`, the sidecar), VD (the OBC renderer).

Everything marked **(unverified)** has not been run in the real host yet; see the end of this file.

## 1. Topology

```
OBC renderer (origin O)                    velmd sidecar (http://127.0.0.1:P)
 └─ <iframe src="/velm/boards.html?...">   ◀── every /api/v1 call, cross-origin,
     origin O (same-origin, required)           Authorization: Bearer <token>
      └─ <iframe src="index.html?...&tab=1">  one per open board tab (also origin O)
```

- **The iframe must be same-origin with the host page.** A cross-origin iframe runs WebGPU at
  30 fps in WKWebView instead of ~190. So the host serves the built bundle (`web/dist`, made by
  `scripts/build-web.sh`) itself, under `/velm/`, and velmd is only the API.
- velmd is started with `--app-origin O` (repeatable) so its CORS answers name O. Allowed
  request headers: `authorization, content-type, if-match`; exposed: `etag`, `x-velm-import`.
- **`apiBase` is `http://127.0.0.1:<port>/`** (or `http://localhost:<port>/`). Inside a host the
  Velm pages add a policy of their own that reaches nothing else: `connect-src 'self' blob: data:
  http://127.0.0.1:* http://localhost:*` and `img-src 'self' data: blob:`. An IPv6 literal
  (`[::1]`) cannot be named in a CSP source at all, so it is not supported.
- The host page's own CSP needs `frame-src 'self'` to frame `/velm/`. The Velm pages carry their
  own policy (a `<meta>`; a framed page does not inherit the host's). If the host's server also
  sends a CSP **header** with the `/velm/` files, both apply, so that header must allow at least
  `script-src 'self' 'wasm-unsafe-eval'`, `style-src 'self' 'unsafe-inline'`,
  `connect-src 'self' http://127.0.0.1:*`, `img-src 'self' data: blob:`, `font-src 'self'` and
  `frame-src 'self' blob:`. The `blob:` is a board tab's export: WebKit treats the tab's
  `<a download href="blob:…">` as a navigation of the tab's frame and checks it against
  `boards.html`'s `frame-src`, so without it WKWebView refuses the download (QA-1). A host that
  saves files itself (`files: "host"`, `velm:save-file`) never reaches that path.
- Serve `.wasm` as `application/wasm`, `.woff2` as `font/woff2`, `.js` as `text/javascript`
  (velmd serves the bundle with `nosniff`; a host server should too). The bundle is everything
  in `web/dist` including `fonts/` — and `fonts/OFL.txt`, Inter's licence (SIL OFL 1.1), which
  may not be separated from the fonts: whatever ships `web/dist` inside the app ships it too.

## 2. The start URL

```
/velm/boards.html?embed=1[&api=<encodeURIComponent(apiBase)>][&board=<id>]
```

| Query | Meaning |
|---|---|
| `embed=1` | Required. Turns the handshake on; without it the page behaves as the standalone web app. |
| `api` | Optional. The API base, e.g. `http://127.0.0.1:54321/`. `velm:init`'s `apiBase` always wins, so it may be left out. Not a secret. |
| `board` | Optional. A board to open in a tab as soon as the library is connected. |

- **No token and no theme in the URL, ever.** Both arrive by `postMessage`.
- `/velm/index.html?embed=1&...` (the board page) also works: when it is framed by anything but
  the Velm shell it forwards itself to `boards.html` with the same query, so a board named in
  `board=` still opens, in a tab.
- `/velm/home.html?embed=1` forwards to `boards.html` too. `signin.html` has no place in a host
  (the token replaces signing in): never load it.

Inside the iframe, the library is the first (pinned) tab and each open board is a tab of its
own: its own `index.html?embed=1&tab=1&board=<id>` iframe, its own wasm instance. A board tab
speaks this same protocol to the shell, and the shell answers it exactly as the host answers
the shell.

## 3. Envelope and trust

Every message, both directions:

```js
{ type: "velm:<name>", protocol: 1, ...fields }
```

- **Sender**: `target.postMessage(message, location.origin)`. Never `"*"`.
- **Receiver** reads a message only if all hold:
  `event.source === <the one window allowed to speak>` (the iframe's `contentWindow` for the
  host; `window.parent` for the iframe), `event.origin === location.origin`,
  `location.origin !== "null"`, `data.protocol === 1`, `typeof data.type === "string"`.
  Everything else is ignored silently. Unknown `type`s are ignored on both sides.
- Velm never reads a property of `window.parent` or `top` except to call `postMessage`, and
  never puts board text (titles, folder names, card text) into `innerHTML`.

## 4. Messages

### Velm → host

| Type | Fields | When |
|---|---|---|
| `velm:hello` | `page: "library"`, `board: string \| null` | On every page load (also after an in-frame reload), **repeated every 500 ms until `velm:init` arrives**. The host answers **every** `hello` with `velm:init`. |
| `velm:ready` | `page: "library"` | When velmd has answered with the token and the library is on screen — once per page load, **and again after a fatal `velm:error` once the library has recovered** (its Retry button, or a new `velm:init`). **This is the message that means "started"**; remove any "Starting" or error cover on it. |
| `velm:state` | `page: "library" \| "board"`, `board: {id, title} \| null`, `tabs: [{id, title, unsaved}]`, `unsaved: boolean` | After `ready`, whenever the active tab, a title, or the unsaved state changes. `page`/`board` describe the tab in front. |
| `velm:error` | `code`, `message`, `fatal: boolean` | When something the host should show went wrong. `fatal: true` means the library itself cannot work (the host should show its own error state); `fatal: false` is one board tab failing (Velm shows it inside the tab, the host may ignore it). |
| `velm:open-link` | `url` (http/https only) | Instead of `window.open`, which the host may deny. The host opens it in the system browser. |
| `velm:flushed` | `id`, `unsaved: boolean` | Answer to `velm:flush`. `unsaved: false` = every edit in every tab was acknowledged by velmd. |
| `velm:save-file` | `id: string`, `name: string`, `mime: string`, `bytes: ArrayBuffer` | **Only to a host whose `velm:init` said `files: "host"`.** A file to save (an export): show a save dialog offering `name` and write `bytes`. Answer `velm:file-saved` with the same `id` **once the write has finished** (or the person cancelled, or the write failed). `name` is already cleaned (no folder, no character Windows or macOS refuses, at most 200 characters); `mime` is a bare MIME type (named `mime` because the envelope owns `type`); `bytes` is at most 512 MiB. |

Error codes (`velm:error.code`):

| Code | Meaning | fatal |
|---|---|---|
| `init-timeout` | No `velm:init` within 15 s. | yes |
| `unauthorized` | velmd refused the token (401/403). | yes |
| `api-unreachable` | velmd did not answer (network error, timeout, wrong port). | yes |
| `no-webgpu` | This WebView has no `navigator.gpu`. | no (per tab) |
| `gpu-unavailable` | WebGPU exists but gave no adapter or device. | no |
| `board-missing` | The board does not exist (404). | no |
| `bad-board` | The board's bytes could not be read. | no |
| `internal` | Anything else; `message` says what. | varies |

### Host → Velm

| Type | Fields | When |
|---|---|---|
| `velm:init` | `token: string`, `apiBase: string`, `theme: "dark" \| "light"`, `colors?`, `font?`, `clock?: "12" \| "24"`, `locale?: string`, `files?: "host"`, `settings?: "host"` | Answer to every `velm:hello`. **Send it again at any time** when velmd restarts with a new port or token: Velm applies it without a reload (open boards keep their unsent edits and resume syncing against the new address). `files: "host"` says the host saves files itself (`velm:save-file`) — for a web view that drops `<a download>`; leave it out and Velm uses the browser's own download. `settings: "host"` says the host shows Velm's settings in its own settings page (VP-VIEW's `shell-extras.js` answers for them); leave it out and Velm shows its own *Settings* dialog. Any other value of either is read as left out. |
| `velm:set-theme` | `theme`, `colors?`, `font?`, `clock?`, `locale?` | On every host theme change, when the system's 12/24-hour switch changes, and when the app's language changes. Applied live, no reload. |
| `velm:open-board` | `id: string`, `item?: string`, `find?: string` | Open the board in a tab (or bring its tab to the front). Optional, as for a search hit: `item` (a document id, `42@7`) is put on screen, and `find` (words, at most 256 characters) opens a new tab's find bar on them. A malformed `item` or `find` is dropped and the board still opens. |
| `velm:new-board` | `title?: string` | Make a board through velmd (`POST /api/v1/boards`; default title "Untitled") and open it in a tab. |
| `velm:show-library` | — | Bring the library tab to the front. |
| `velm:visibility` | `visible: boolean` | When the host hides or shows the Velm tab. Hidden: every board stops rendering (syncing continues). After 2 s hidden a board gives back its GPU memory (canvas buffers, multisampled target, glyph pages), and after 60 s its pictures too. Shown again, it is drawn at once, in the task that receives the message; pictures given back are fetched again as they are drawn. A board tab behind another tab does the same, and so does a board whose page is hidden (`document.hidden`). |
| `velm:flush` | `id: any` | Before the host stops velmd or quits. Velm pushes every pending edit and answers `velm:flushed` with the same `id` within **6 s**; wait for it (7 s at most). |
| `velm:file-saved` | `id`, `saved: boolean`, `error?: string` | Answer to `velm:save-file`, sent **only once the write has finished**: `saved: true` once the bytes are written; `saved: false` and no `error` when the person cancelled; `saved: false` with `error` — one line in the host's own words, such as the system's error — when the write failed. The board says "Exported X." only for `saved: true`, nothing for a cancel, and "Could not save X: <error>." in its error tone for a failure. Velm shows at most 300 characters of `error`; a blank one counts as a cancel, and `error` beside `saved: true` is ignored. |

`colors` (all optional, `#rgb`, `#rrggbb` or `#rrggbbaa`; anything else is dropped):
`canvas, surface, raised, border, text, muted, accent, accentText, onAccent, danger`.
They become CSS custom properties on `<html>` (`canvas → --velm-bg`, `surface → --velm-surface`
and `--velm-float`, `raised → --velm-surface-raised`, `border → --velm-border`,
`text → --velm-text`, `muted → --velm-text-muted`, `accent → --velm-accent`,
`accentText → --velm-accent-text`, `onAccent → --velm-on-accent`, `danger → --velm-danger`);
`font` becomes `--velm-font-sans`. `accent` also colours the selection on the board canvas.
A message without `colors` removes the previous ones.

`clock` is the system's 12/24-hour setting: `"12"` ("4:31 PM") or `"24"` ("16:31"); the numbers
12 and 24 are read the same, anything else is no clock. A web view formats times by its
language and no web page can read the system's switch, so **only the host can supply it**. It
is part of the look, like `colors`: **send it in every `velm:init` and every `velm:set-theme`**.
A message without it means "follow the language" (the times of `en-US` are 12-hour, those of
`en-GB` 24-hour), and that is also what to send when the host cannot tell. Where a host can
read the switch (suggestions from VG, not verified here, since there is no host in this
repository): macOS `AppleICUForce24HourTime` → `"24"` and `AppleICUForce12HourTime` → `"12"`
(Electron: `systemPreferences.getUserDefault(key, 'boolean')`), with neither set the region's
default, `new Intl.DateTimeFormat(app.getSystemLocale(), { hour: 'numeric' })
.resolvedOptions().hourCycle` (`h23`/`h24` → `"24"`); Windows `HKCU\Control Panel\International\sShortTime`
(a format with `H` → `"24"`, with `h` → `"12"`); Linux the same `Intl` test on `LC_TIME`'s
locale. Velm applies it as `<html data-velm-clock="12|24">` on the library and on every board
tab, and takes the attribute away for a message without it.

`locale` is the language the host app is shown in, as a locale tag: `"ja-JP"`, `"ko"`,
`"zh-Hant-TW"` (a POSIX `"ja_JP.UTF-8"` is read too; at most 64 characters, a 2–8 letter
language, then `-` `_` `.` `@` parts of letters and digits; anything else is dropped). It
decides how Han characters with no kana or Hangul beside them are drawn — a kanji-only note
is Japanese for `ja…`, Korean for `ko…`, Chinese otherwise — as the desktop decides from the
machine's locale. Like `clock` it is part of the look: **send it in every `velm:init` and
every `velm:set-theme`**. A message without it means the web view's own language
(`navigator.language`), which is the system's in the usual case, so a host needs to send it
only when the app has a language setting of its own (Electron: `app.getLocale()`;
`app.getSystemLocale()` is the system's). A change is applied live: every board lays out its
words again, and fetches the face the new language draws Han in.

### Between the shell and a board tab (inside Velm; hosts never see these)

A board tab is `index.html?embed=1&tab=1&board=<id>`, framed by `boards.html`. It speaks the
same envelope under the same trust rules, with the shell in the host's place:

- **tab → shell**: `velm:hello {page: "board", board}`, `velm:ready {page: "board", board: {id}}`
  (once the board has drawn and, where it can be edited, its paste listener and tools are
  mounted and editing is on, so whatever acts on ready finds a board that takes an edit),
  `velm:state {page: "board", board: {id}, unsaved}` (folded into the shell's own `velm:state`),
  `velm:error` (forwarded to the host with `fatal: false`), `velm:flushed`, `velm:open-link`
  (forwarded), `velm:show-library` (the board's way back to the library — a tab never loads the
  library inside itself), `velm:save-file` (relayed to the host under an id of the shell's own),
  `velm:open-board {id, title?, item?, find?}` (another board, which a tab cannot open itself:
  a hit on another board in its find bar's *All boards*, or the board *Import from Miro…* has
  just made; see below).
- **shell → tab**: `velm:init` with three more fields — `title` (the board's name for its bar,
  sent again on a rename), `links: "host" | "window"` (hand links up, or open them itself when
  no host is above), `files: "host" | "page"` — and `velm:set-theme`, `velm:visibility` (only
  the board in front is visible, and only while the host shows Velm), `velm:flush {id}`,
  `velm:file-saved {id, saved, error?}` (the host's answer under the tab's own id, its `error`
  trimmed to one line of at most 300 characters and left out when blank), `velm:reveal {item?, find?}`. `velm:init` and `velm:set-theme` carry the host's
  `clock` and `locale` when it named them, so every tab — and one opened later — shows the same
  clock and draws Han alike.
- A hit from the library's search inside boards opens its board with `item` (a document id,
  `<peer>@<counter>`) and `find` (the words) in the tab's address; `find.js` reads both. When the
  board is already open in a tab the shell brings it to the front and sends `velm:reveal {item,
  find}` instead, which puts the item on screen and selects it (`velm_reveal_item`), then opens
  the tab's find bar on the words with the item's row marked, searching this board (`find.js`
  `arrive`, read with the address's rules: `arrivalOf`). A reveal that comes before the find bar
  is mounted waits for it (VA, 2026-12-10).
- A tab's `velm:open-board` is opened exactly so: the shell validates it (`embed.js`
  `readBoardRequest`: an `id` of 1–256 characters is required; a malformed `title`, `item` or
  `find` is dropped), names the tab by the library's title — else the request's, until the
  library lists the board, which it is asked to do — and opens a new tab with `item` and `find`
  in its address, or brings the open tab to the front with `velm:reveal {item, find}`. A tab that is
  still loading gets its reveal the moment it says `velm:ready`. The host also accepts `item`
  and `find` in its own `velm:open-board`, handled the same way.
- At most four board frames are live at once (two on a touch screen). The least recently used
  one with nothing unsaved gives its frame up and reloads when it is next shown; a tab with
  unsaved edits never does. Closing a tab pushes its edits first and asks before it would lose
  any.

## 5. Lifecycle

1. Host creates the iframe with the start URL and listens for `message`.
2. Velm → `velm:hello` (repeated). Host → `velm:init`.
3. Velm connects to velmd with the token. Success → `velm:ready`, then `velm:state`.
   Failure → `velm:error` (fatal) and an in-page explanation with a Retry button. Retry, or a
   new `velm:init`, reconnects; `velm:ready` is sent again when it works.
4. While running: `velm:set-theme`, `velm:open-board`, `velm:new-board`, `velm:show-library`,
   `velm:visibility` from the host; `velm:state`, `velm:open-link` from Velm.
5. velmd restarted (new port/token): host → `velm:init` again. Nothing else is needed.
6. Quit / stop velmd: host → `velm:flush {id}`, waits for `velm:flushed {id}` (≤ 7 s), then stops velmd.

**Keep the iframe alive while the Velm tab is hidden** (hide it, do not remove it) and send
`velm:visibility {visible:false}`. Removing it throws away every open board tab, each board's
undo history and the camera positions; the open tabs are restored from `sessionStorage` on the
next load, but undo history is not. If the host must remove it, it should send `velm:flush`
first; the `pagehide` flush still runs as a last resort.

## 6. What Velm stores

Nothing that must survive a restart. The token is never stored. Edits are pushed to velmd
within one frame of being made (velmd is the record). `sessionStorage` holds the list of open
tabs (`velm.tabs`) and the last host theme (`velm.theme`, to paint the first frame in the right
colours). A new velmd port changes nothing (the iframe origin is the host's).

## 7. Inside Velm (for Velm modules)

- In a host, every module is handed `token: null`. `embed.js` replaces `window.fetch` so that any
  request under the API base carries the token; requests anywhere else are untouched. Do not
  build `?token=` into URLs and do not point `<img src>` / `<a href>` at the API (fetch, then use
  a `blob:` URL).
- The theme is `<html data-velm-theme="dark|light">`; a `velm:themechange` event (detail
  `{theme, changed, clock}`) fires on `window` whenever it is applied. The canvas side is the
  wasm export `set_theme("dark" | "light")` plus `set_accent("#rrggbb" | "")`.
- The locale Han is read by is the wasm export `velm_set_locale(tag)`: `viewer.js` passes
  `embed.js` `localeFor(host's locale, window)` — the host's, else `navigator.language` —
  with every look (before `start`, so the first frame already uses it) and on the window's
  `languagechange`. The next frame applies it; a change of language lays every block out
  again, and the widgets' words too.
- The host's clock is `<html data-velm-clock="12|24">`, absent when the host named none. Read it
  each time a time is shown — `history.js` `clockFrom(document)` gives `{hourCycle: 'h12' |
  'h23'}` or `{}` for `Intl.DateTimeFormat` — never once at mount: it changes live. Absent means
  the language's convention, which `Intl` follows when no `hourCycle` is given. (The library
  shows dates and "3 days ago", no times of day, so nothing there reads it yet.)
- To open another board from inside one, call `search.js` `openBoardElsewhere(window, {id,
  title, item, find})`: a cancelable `velm:open-board` event on `window`. In a board tab
  `embed.js` `installBoardHandoff` takes it (`defaultPrevented`) and asks the shell; a page
  that is not framed goes to the board itself. Never navigate a tab to another board.
- `window.open` is replaced by a hand-off to the host (`velm:open-link`) for http/https URLs.
- Every board module (`find.js`, `export.js`, `history.js`, `import.js`) is mounted with
  `apiBase`: the API root with no trailing slash, `''` when the API is the page's own origin.
  Build API URLs from it, never from `location` — inside a host the page and the API are on
  different origins. A module whose mount throws is skipped with `velm: <file> did not mount`
  in the console, and the modules after it still mount (`viewer.js` `mountPart`).
- A board tab has `window.velmShowLibrary()`: the way back to the library (for example the
  *All boards* link on a board's error card). Never navigate a tab to `boards.html`.
- To save a file, raise a cancelable `velm:save-file` event on `window` with
  `detail: {name, type, blob}` before falling back to `<a download>`. If it was taken
  (`defaultPrevented`), the host is saving it and `detail.saving` is a promise of `true`
  (saved) or `false` (cancelled — or no answer in ten minutes, when nobody knows, so say
  nothing), **rejected with an `Error` whose message is the host's `error`** when the save
  failed (`'the file could not be read'` when the blob's bytes could not be read). `export.js`
  `saveFile` turns these into its words: "Exported X.", nothing, or "Could not save X: …".
- Library thumbnails are fetched with the token and shown as `blob:` URLs.
- With `?debug=1` a board page has `window.velmReports` — read-only `boot()`, `theme()`,
  `camera()` (`camera_report`: device zoom, centre, and the zoom a person reads in CSS pixels),
  `view()` (`view_report`: the camera, the content bounds and the fit inset, as JSON),
  `push()`, `sync()`, `paused()`, `links()` (VF2's link-card fill, `links.js`: whether it is
  mounted, its counters, and how many cards on screen still lack something), `fonts()` (the
  font loop, `fonts.js`: its counters, the faces loaded with their sizes, and `board`, the
  `velm_font_report` JSON `{"blocks","missing","lang"}` — blocks shaped now, how many still
  hold a missing glyph, and the language Han with no cue is drawn in), `locale()` (`{host,
  applied}`: the host's locale or `null`, and the one handed to the engine), `held()` (the input held while the board opens: `{mode, size}`) and
  `edit()` (`velm_edit_report` read: `{editing, selected, dragging, marquee, items}`) — for
  `web/tests/e2e.mjs`. Nothing in it changes a board.
- A board that can be edited fills its link cards in from velmd's `GET /api/v1/link-preview`
  (`links.js`, mounted by `viewer.js`; sidecar mode only — a server without the route answers
  404 and the loop stops asking). Its requests go through the authorising `fetch`, like
  every other, and it asks nothing while the tab is behind another (`velm:visibility`).
  Settings ▸ *Fetch link previews* (`velm:link-previews` on `window`, `detail: {on}`, raised by
  VP-VIEW's `board-extras.js`) stops the loop, and turning it on again starts a fresh one.
- Every board fetches the machine's own fonts for the characters its bundled fonts cannot draw
  (QA-4; `fonts.js`, mounted by `viewer.js` for every board, editable or not). The text engine
  notes each block it shapes; four times a second the loop takes what it still lacks
  (`velm_font_wants`), asks velmd once per set of characters and weight
  (`GET /api/v1/fonts?chars=…&bold=0|1`), fetches each face it has not claimed yet once
  (`GET /api/v1/fonts/{id}`), and hands the bytes to `velm_font_add`, which drops every shaped
  block so the next frame draws with the face. At most two requests are out at a time; a
  failure is tried three times (2 s, then 4 s) and then given back (`velm_font_failed`,
  `velm_font_release`); a 404 from the list, or a 401 or 403 from either route, stops the
  loop for good (a shared server has no font routes), and a face that is gone (404) is given
  back; nothing is asked while the tab is hidden. A colour face (emoji) arrives as metrics
  only (`drawn: true`), and the board draws each of its glyphs with a 2D canvas (`text.rs`
  `CanvasDrawer`) into the colour atlas. A Latin board asks nothing.
- **Nothing pasted or dropped while a board opens is lost** (QA-6). `viewer.js` installs
  `pictures.js` `holdInput(window)` before anything else: until the board can take an edit, a
  paste outside a field and a drop on the page are claimed (`preventDefault` and
  `stopImmediatePropagation` in the capture phase at the window) and kept, up to 20. Once the
  editing tools are mounted they are handed back in order — each paste dispatched again as a
  `ClipboardEvent` carrying a copy of its data at the document, so every listener that would
  have seen it does (Miro's import first), and each drop to `pictures.js` `placeDrop` where it
  fell — one at a time, after each picture has finished sending. What nothing took is said
  once, as is what was over the limit. On a board that cannot be edited the held input is said
  to be lost ("This board cannot be edited, …"), and so is every later paste or drop; if the
  board never opened, the hold goes away and the console notes what it held. `velm:ready` follows the editing mounts, so a
  host's first edit after it never needs the hold.

## 8. Verified, and not yet

**Verified** in Chrome 158 on macOS 27 (headless, with a real WebGPU adapter) by
`web/tests/e2e.mjs`, against a real sidecar velmd on another origin with a 64-hex token: the
handshake and `velm:ready`; filing through the real menus and dialogs (new folder, star, move
to a folder, rename, duplicate, delete, restore, empty Recently deleted); board tabs (open from
the library, `velm:open-board`, `velm:new-board`, `velm:show-library`, close, restored after a
reload); `velm:set-theme` live on the library and on an open board's canvas; sync going live
and a real edit reaching velmd, before and after velmd restarts on a new port and token with a
new `velm:init`; `velm:flush` / `velm:flushed`; `velm:save-file` / `velm:file-saved` from a
board tab through the shell to the host (with the test host's answer); the library's search
inside boards and opening a hit; the *Import from Miro* panel; ⌘C then ⌘V on a board (the
copy's words and marker, and a pasted copy reaching velmd); the token in no address and no
storage; velmd refusing `boards`, `library` and `search` with no token or a wrong one
(`health` answers without it); Zoom to fit keeping the board clear of every island at 1x and at
an emulated 2x, the zoom a person reads (`camera_report`'s 4th field) being the device zoom
over the ratio, a change of density keeping it; `fonts/OFL.txt` being served; a board tab's
*All boards* hit on another board opening it in a new tab (`item` and `find` in its address,
its find bar open on the words), the same hit with that board open bringing its tab to the
front with `velm:reveal` and no reload, a board the library had not listed opening under the
asker's title and then being listed, and a malformed `velm:open-board` opening nothing; the
host's `clock` reaching the library and every tab by `velm:set-theme` and by `velm:init`, a tab
opened afterwards, and `history.js` formatting by it over the language (16:31 in `en-US` with
`"24"`, 4:31 pm in `en-GB` with `"12"`), and no clock putting each language back; and a pasted
address becoming a link card that `links.js` fills in through velmd from a page served on
127.0.0.1 (title, blurb, picture and icon; asked once; pushed and flushed); a host's
cancelled and failed saves (`saved: false` without and with `error`) reaching the exporter as
`false` and as a rejection with the host's words, cut to 300 characters; explicit ink on a
dark board (a pen stroke, and a border set to `#1A1D1F` through the inspector) drawn at
13.50:1 and kept as it is in light; a paste made while a board opens (`tools.js` answered 3 s
late) claimed, held and made into a sticky once the board could take it, before which the tab
did not say ready; and words in Arabic, Hebrew, Japanese, Korean, Chinese, Thai, Devanagari
and emoji drawn with no missing glyph from the faces velmd sent, the emoji in colour by the
canvas; and a kanji-only note drawn as the browser's language reads it (Chinese for `en-US`),
redrawn in the Japanese face when the host's `velm:set-theme` names `locale: "ja-JP"`, and
drawn as at first again when a look names none. Standalone (`velmd serve --web`): the library and a board tab on the same origin.
Export (`--only export`, a sidecar serving the bundle; QA-12): tabs that never had them on
screen export a board with Arabic, Japanese, Thai and emoji in a table, a chart's categories,
a mind map, a kanban board and two stickies on a frame. The FIRST PNG fetches every face its
words need before it draws (the dialog says "Fetching fonts…"), measures and draws every word
with no glyph missing, and is pixel for pixel the second; the first SVG and the first PDF are
byte for byte those of a tab that showed the words, and the PDF draws its lines no font it
embeds can set as pictures (no box, no `?`). With every font request failing as offline, the
PNG is still written and the toast names the boxed characters and why, in the error tone.

**Verified in a real host** (OBC's own QA runs, `e2e/velm/tauri-app.ts` and `real-app.ts` in
the OBC checkout; REV-VOBC 2026-12-10 01:02, 24/24 twice): in OBC's Tauri shell (WKWebView,
macOS) the page's `location.origin` is `tauri://localhost`, the handshake, theme and board tabs
work, a board draws with WebGPU, and a PNG and an SVG export go through `velm:save-file` to the
shell's save panel (answered by its test mode) and back as `velm:file-saved`; ⌘Q makes the page
push its last edit (`velm:flush`) before velmd stops; and (VA, 04:39) the host's `velm:open-board
{id, find}` for a board already open brings its words to that tab's find bar (`velm:reveal`,
"1 of 12"), with no reload. In Electron (`codebot-app://app`) the same
handshake, the board and the 7a–7e host requests; and (VA, 04:52, Electron 45 dev run of the
production bundle) the page's calls to velmd on `http://127.0.0.1:<port>` succeed with no Local
Network Access question asked.

**Not yet verified:**

- `fetch(..., {keepalive: true})` with an `Authorization` header (needs a CORS preflight) during
  `pagehide` in WKWebView and WebView2. The `velm:flush` round trip is the reliable path; this is
  the last resort.
- Anything in WebView2 (Windows). In WKWebView only what OBC's Tauri run checks (above).
- `velm:save-file` in Electron with a real save dialog, and a failed save (`error`) from a real
  host: the Tauri run checks saved files only.
- QA-4's fonts in WKWebView and WebView2, and on Windows at all: the canvas drawing the emoji
  and the faces velmd lists there.

## 9. Commands, presentation and settings (VP-VIEW)

The desktop's menus reach a host as one table: `web/commands-table.js`, generated from
`vellum_ui::Command` by `crates/vellum-ui/tests/web_commands.rs` (which fails when the two
drift). Its `id`s (`"CommandPalette"`, `"PresentationMode"`, `"OpenSettings"`, `"About"`, …) are
the ones these messages carry. Inside Velm, `board-extras.js` (each board tab) and
`shell-extras.js` (the library page) speak them; a host needs none of them to work, and every
one is safe to ignore.

### Velm → host

| Type | Fields | When |
|---|---|---|
| `velm:presentation` | `active: boolean`, `board: string` | A board tab started (`true`) or stopped (`false`) *Presentation mode* (⇧⌘P, the palette, the Board menu, or `velm:run-command`). While it is on, the board fills the tab: every island is hidden, the library's tab strip too, and the arrow keys, Space, Page Up/Down, Home, End and Esc step through the board's frames (the desktop's order: each frame's `order`, then depth). **Velm does not ask for full screen inside a host** — the host decides: it may hide its own chrome, or put its window in full screen, while `active` is `true`, and put it back on `false`. A page with no host above it asks the browser for full screen itself. |
| `velm:settings` | `schema`, `values`, `revision: string`, `error?: string` | Velm's own settings, for a host that shows them in its settings page. Sent once the library has its server (after `velm:ready`), whenever any of them changes — from a board's palette or menu, from Velm's own dialog, from another tab, or from `velm:set-setting` — and in answer to `velm:get-settings`. `error` (one sentence) is present only when the change just asked for was refused; `values` are then what velmd still holds. |
| `velm:open-settings` | `section: "velm"` | **Only to a host whose `velm:init` said `settings: "host"`.** A person chose *Settings…* in Velm (⌘, , the palette, or the Board menu): open the host's settings page at Velm's section. To any other host Velm opens its own *Settings* dialog and says nothing. |

`schema` is the desktop's *Board* band, in its order and with its words (the ⌘/Ctrl in a
description follows the platform); each row also carries `default`, and a host should skip a
row whose `type` it does not know rather than guess:

```text
[{ "key": "align_objects", "type": "boolean", "section": "Board", "label": "Align objects",       "description": "…" },
 { "key": "snap_to_grid",  "type": "boolean", "section": "Board", "label": "Snap to grid",        "description": "…" },
 { "key": "link_previews", "type": "boolean", "section": "Board", "label": "Fetch link previews", "description": "…" }]
```

`values` is `{ align_objects, snap_to_grid, link_previews, minimap }`, all booleans (the
desktop's defaults: `true`, `false`, `true`, `false`). `minimap` is not in `schema` — it is a
view toggle (⌥⌘M), kept so a board opens with the map as it was left — but a host may show it.
The desktop's *Appearance* band is not offered: the host owns the accent (`velm:init`
`colors.accent`), and a browser draws no translucent panels.

**"Fetch link previews" off is a promise**: velmd's `GET /api/v1/link-preview` then makes no
network request at all (it answers the card the desktop keeps when its switch is off: the
address and the site's name), and every open board stops asking; on again, the cards on screen
fill in, and *View ▸ Fill in link cards* fetches the rest.

### Host → Velm

| Type | Fields | When |
|---|---|---|
| `velm:get-settings` | — | Velm answers `velm:settings`. |
| `velm:set-setting` | `key: "align_objects" \| "snap_to_grid" \| "link_previews" \| "minimap"`, `value: boolean` | The person changed one in the host's settings page. Velm stores it in velmd (`POST /api/v1/preferences`, `If-Match` on the revision, read again and retried once on a 409), puts it on every open board, and answers `velm:settings` with the new values — or with `error` and the values velmd still holds (an unknown key, a value that is not a boolean, a server that refused). |
| `velm:end-presentation` | — | Stop presenting: the host's own Esc, the window leaving full screen, or the Velm tab being hidden. Velm answers `velm:presentation {active: false}`. |
| `velm:run-command` | `id: string` | Run one command of the table, as if chosen from Velm's palette: on the board in front, or on the library when no board is (where only *New board*, *Open board*, *Commands…*, *Settings…*, *Keyboard shortcuts*, *Documentation*, *About Velm* and the preference toggles run, and the rest say "Open a board first"). For a host menu item such as "Velm ▸ Commands…" or "Velm ▸ Keyboard shortcuts". An `id` the table does not have is ignored; one that cannot run now says why on the board, as the palette greys it. |

### Between the shell and a board tab

- **tab → shell**: `velm:presentation {active}` (the shell hides its strip and forwards it to
  the host with `board`), `velm:settings-changed {values, revision}` (a switch changed in this
  tab: the shell tells every other tab and the host), `velm:open-settings {section}` (forwarded
  to a `settings: "host"` host, else answered with `velm:show-settings`), `velm:close-board
  {say?, discard?}` (*Close board*: the shell closes the tab as its ✕ does, pushing first; and
  *Delete board…*, with `discard: true`, after the board moved to Recently deleted: the tab goes
  without pushing again; `say` is shown), `velm:library-changed` (the tab filed something —
  starred, duplicated, made a board — and the library reads itself again).
- **shell → tab**: `velm:settings-changed {values, revision}`, `velm:show-settings` (open Velm's
  own dialog), `velm:end-presentation`, `velm:run-command {id}`.

### Where it is kept

velmd keeps the four switches and each board's start view in its own `library.json`, under
the keys the desktop app uses in its copy (`crates/velmd/src/prefs.rs`):
`GET/POST /api/v1/preferences` and `GET/POST /api/v1/boards/{id}/start-view`
(`{"camera": [x, y, zoom] | null}`, zoom in device pixels per world unit, the desktop's unit).
*Set start view here* writes it; a board opens at it unless its address names a place
(`item=` or `zoom=`); *Go to start view* fits the board when there is none, as the desktop does.

**Verified** in Chrome on macOS (headless, real WebGPU) by `web/tests/vp_view.e2e.mjs`, standalone
and in a test host against a sidecar velmd with a token: see `docs/embed/vp-view.md`. Not
verified: a real host (REV-VOBC's Open Bot Code tab) answering these.
