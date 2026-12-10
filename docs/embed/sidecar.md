# velmd as a sidecar

How another program, Open Bot Code (OBC), runs `velmd` as its child process and talks to it.
Owner: stream VB (`crates/velmd`). The page side of the embed (iframe, `postMessage`) is in
`docs/embed/protocol.md`. OBC's supervisor is `crates/velm-host` in the OBC repo, and its status
file is `docs/rust-migration/status/velm-host.md`.

API generation: **2** (`api` in the ready line and on `/api/v1/health`).

## Start

```text
VELMD_TOKEN=<secret> velmd serve --sidecar --data-dir <DIR>
    [--port <N>] [--app-origin <ORIGIN>]... [--parent-pid <PID>] [--no-stdin-watch] [--web <DIR>]
```

| Argument | Meaning |
| --- | --- |
| `--sidecar` | Sidecar mode. It binds `127.0.0.1` only, the token is required for every API route, accounts are off and the stdout protocol below is on. `--addr` and `--behind-https` are refused (exit 64). |
| `--data-dir <DIR>` | Where everything lives. velmd creates `<DIR>/boards` and `<DIR>/blobs` if they are missing. It refuses (exit 64) a folder inside the native app's own data folder (`Application Support/Vellum`, `AppData/Roaming/Vellum`, `.local/share/Vellum`, compared without case). |
| `--port <N>` | `0` (the default in sidecar mode) means any free port. The port that was actually bound is in the ready line. A port that is taken gives the error line `port-unavailable` and exit 1, so the host can try again with `0`. |
| `--app-origin <O>` | An origin that may call velmd across origins (CORS). The flag can be repeated, and one value may also be a comma-separated list. It must be exactly `scheme://host[:port]` in lower case, with no path and no trailing slash. `null` and `*` are refused (exit 64). |
| `--parent-pid <PID>` | velmd stops when this process ends (see Stop). |
| `--no-stdin-watch` | Do not stop on stdin EOF. This is for manual runs from a terminal. It is only accepted with `--sidecar`. |
| `--web <DIR>` | Optional. velmd also serves the static web bundle from `<DIR>`. It is not needed when the host serves the bundle itself, as OBC does. |

**Token.** It comes from the environment variable `VELMD_TOKEN` only, never from an argument,
because arguments are visible in `ps`. It must be at least 32 characters of printable ASCII with
no spaces. A missing or weak token is exit 64. OBC sends 64 random hex characters.

**App origins: what to pass.** velmd accepts any valid origin. These are the ones OBC uses
(chosen in `velm-host`):

| Host | Origin |
| --- | --- |
| Electron, packaged | `codebot-app://app` |
| Electron, development | the origin of `ELECTRON_RENDERER_URL` (for example `http://localhost:5173`) |
| Tauri on macOS (WKWebView) | `tauri://localhost` |
| Tauri on Windows (WebView2) | `http://tauri.localhost`, or `https://tauri.localhost` if the app turns on `useHttpsScheme` |
| Tauri, development | `http://localhost:5199` |

These were not checked in a real Electron or Tauri build here. Two notes for the host:

- Electron's renderer CSP must allow `connect-src http://127.0.0.1:*`.
- A Chromium that applies Private Network Access sends `Access-Control-Request-Private-Network:
  true` in the preflight. velmd answers `Access-Control-Allow-Private-Network: true`, but only to a
  listed origin.

## Files in the data folder

| Path | What | Written by |
| --- | --- | --- |
| `<DIR>/boards/*.vellum` | the boards (SQLite, Loro CRDT, history and restore points inside) | board routes; purge removes one, with its `-wal`/`-shm` |
| `<DIR>/blobs/` | pictures and Miro backups, content-addressed (BLAKE3) | blob, import, archive and link-preview routes |
| `<DIR>/boards/velmd.lock` | the one-writer lock | velmd while it runs |
| `<DIR>/boards/library.json` | the desktop's keys: folders (`spaces`), `starred`, `trashed`, the switches `link_previews`, `align_objects`, `snap_to_grid`, `minimap`, and `start_views`; plus velmd's `last_push` (see **Library**). Every other key is kept as it is | `POST /api/v1/library`, `POST /api/v1/preferences`, `POST …/start-view`, duplicate, purge, empty-trash |
| `<DIR>/boards/purged.log` | ids of boards an older velmd hid instead of deleting (files kept); read, never written | nothing now |
| `<DIR>/boards/archives.json` | which blobs are Miro backups, and what is in them | `POST /api/v1/archives` |

velmd never renames a file. It removes one thing only: a board, with its `-wal`/`-shm`, that a
person deletes permanently from Recently deleted, as the desktop does. `crates/velmd/tests/rule_zero.rs`
holds the crate to that one site (RULE ZERO).

## stdout: one JSON object per line

In sidecar mode stdout carries only these lines, each flushed at once. Everything else (the
banner and the log) goes to stderr, which is for people.

```text
{"velmd":"ready","port":53122,"pid":4242,"version":"1.1.0","sha":"<git sha>","url":"http://127.0.0.1:53122","api":2}
{"velmd":"error","code":"usage"|"data-locked"|"startup"|"port-unavailable","message":"..."}
{"velmd":"stopped","reason":"stdin-eof"|"parent-exit"|"signal"|"shutdown-route"}
```

- **ready** is printed after the listener exists, so a connection made as soon as the line is read
  is never refused.
- **error** replaces the ready line when the start fails, and the exit code follows it.
- **stopped** is the last line of a clean stop.

**A closed stdout or stderr is not an error.** When the app dies, the pipes it held close with
it. Every write velmd makes to stdout or stderr drops a failed write instead of panicking, so the
stop that follows is still clean. Tests: `it_stops_cleanly_when_nobody_reads_its_output_any_more`,
`when_its_parent_dies_it_exits_zero_with_nobody_reading_its_output` and
`when_the_app_is_killed_velmd_stops_and_frees_its_folder`.

## Exit codes

| Code | Meaning | Retry? |
| --- | --- | --- |
| 0 | stopped cleanly (any reason above) | - |
| 64 | usage: bad arguments, a missing or weak token, a refused folder | no |
| 75 | `data-locked`: another velmd holds this data folder | later |
| 1 | `startup` or `port-unavailable`: cannot bind, cannot create a folder | yes (`port-unavailable`: at once with port 0) |

## One writer per folder

velmd takes an exclusive OS lock on `<DIR>/boards/velmd.lock`: `flock` on Unix, `LockFileEx` on
Windows (`std::fs::File::try_lock`). A second velmd on the same folder exits 75. The lock
belongs to the process, so a crash or `kill -9` releases it, and the file left behind locks
nothing. The native app never opens OBC's folder: it syncs with velmd over HTTP.

## Stop

Every way of stopping leads to the same orderly stop:

1. stdin reaches EOF (the host closes the pipe, or dies). This is on by default.
2. The process named by `--parent-pid` ends.
   - Windows: a wait on a process handle opened at start, so a reused pid cannot fool it.
   - Unix: checked every 0.5 s. Without `--parent-pid`, Unix also stops when velmd is
     re-parented.
3. A signal: SIGTERM, SIGINT or SIGHUP on Unix; Ctrl-C, Ctrl-Break, close, log-off or shut-down
   on Windows.
4. `POST /api/v1/shutdown` with the token. The answer is 202 `{"stopping":true}`. This is the
   stop to use on Windows, which has no SIGTERM.

What happens then:

- New connections are refused.
- Running requests get 5 s to finish.
- Then the board, records and accounts locks are taken and held while the process ends, so no
  board write is cut in half.
- The stopped line is printed, and the exit code is 0.

velmd keeps no unsaved board state in memory: every request that changes a board commits one
SQLite transaction (`synchronous=FULL`) before it answers. So "flushing all boards" means that
no transaction is left half done. Unsent edits in a tab are the page's to push first
(`velm:flush` in `protocol.md`).

## Security

- **Token.** Send `Authorization: Bearer <token>`. A `?token=` query parameter is also accepted,
  for the standalone web pages, but the embed never builds one (`protocol.md`). Without the
  token every `/api/v1/*` route answers 401, with no loopback exemption. Only `/api/v1/health`,
  the CORS preflight and the static bundle are open.
- **Host guard.** The `Host` header must be `127.0.0.1:P`, `localhost:P` or `[::1]:P` (P = the
  bound port). Anything else gets 421 before any other check. This guards against DNS
  rebinding, so keep that Host if you proxy.
- **CORS.** Only a listed origin is echoed in `Access-Control-Allow-Origin` (never `*`), with
  `Vary: Origin`. The preflight is answered before the token check, with `Max-Age: 600`.
  - Allowed headers: `authorization, content-type, if-match`.
  - Allowed methods: `GET, POST, DELETE, OPTIONS`.
  - Exposed headers: `etag, x-velm-import`.
- **Accounts are off.** `GET /api/v1/whoami` answers 401 with a signed-out body, so the client
  draws no account UI. Sessions, accounts, invites and sharing answer 403.
- **JSON-only writes.** Writes that take a small JSON body refuse a form-encodable
  content type, so a page elsewhere cannot forge them.

## Routes

All need the token except where marked open. `{id}` is a board id (its file stem,
percent-encoded in the URL). Sizes are request-body limits.

**Server**

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/v1/health` (open) | - | `{"velmd":"<version>","sha","ok":true,"pid","mode":"sidecar","api":2}` |
| `POST /api/v1/shutdown` | - | 202 `{"stopping":true}` (404 on a server that is not a sidecar) |

**Boards**

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/v1/boards` | - | `[{"id","title","items","modified"}]`, most recently changed first |
| `POST /api/v1/boards` | the name, text, at most 1 KiB | `{"id","title"}` |
| `POST /api/v1/boards/{id}/rename` | the new name, text | `{"id","title"}` (the title changes, the file keeps its name) |
| `POST /api/v1/boards/{id}/duplicate` | `{}` JSON | `{"id","title"}`: a full copy with history and restore points, titled "… copy" and filed beside the original |
| `GET /api/v1/boards/{id}/snapshot` | - | the Loro snapshot, octet-stream |
| `GET /api/v1/boards/{id}/export?format=svg\|png\|pdf[&frame=<item id>][&scale=<0.25..4>]` | - | the file (see **Export** below) |
| `POST /api/v1/boards/{id}/sync` | `[u32 LE vv length][vv][delta]`, at most 8 MiB | `[u32 LE vv length][vv][update]` |

**History** (restore points)

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/v1/boards/{id}/history` | - | `{"points":[{"id","created","label","automatic","title","items","bytes"}]}`, newest first, `created` in ms |
| `GET /api/v1/boards/{id}/history/{point}` | - | that point's snapshot, octet-stream |
| `POST /api/v1/boards/{id}/history` | `{"label":"…"}` (1-120 characters) | `{"id","label"}` |

There is no restore route. The tab restores with `LoroDoc::revert_to` and `/sync`, so a restore
is an ordinary, undoable edit. `/sync` takes automatic points on the desktop's schedule: at most
one per 5 minutes of changes, and the newest 20 are kept. Labelled points are never pruned.

**Library** (folders, stars, Recently deleted)

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/v1/library` | - | `{"revision","boards":[{"id","title","items","modified","starred","space","trashed","thumbnail"}],"spaces":[{"name","pinned","boards"}]}` and `ETag` |
| `POST /api/v1/library` | the filing, JSON, at most 256 KiB; optional `If-Match: <revision>` | 204 and `ETag`; 409 if the revision changed |

The filing has two writers, the tab and the desktop's push, and neither undoes the other:
- **With `If-Match`** (the tab, and a desktop from this build on): the writer read the filing and
  merged its change into it, so the body is written as sent.
- **Without `If-Match`** (an older desktop's push, which reads nothing first): the body is merged
  field by field (`vellum_store::filing::merge`) against what the previous such push sent, kept
  under `last_push` in `library.json`. What the push changed since then is taken; everything a tab
  did meanwhile stays. Where both changed one field, the push wins. The first such push has no
  base and drops nothing from either side. `GET` never shows `last_push`.

A desktop from this build reads `GET /api/v1/library` when its library changes and every 30 s,
merges the same way against its own base (`remote-filing.json` in its boards folder), and writes
with `If-Match` (on 409 it reads and merges again). So the tab's filing reaches the Mac too.
A folder renamed on one side keeps the boards only the other side knows.
| `POST /api/v1/boards/{id}/purge` | `{}` | 200 and the library; 409 unless the board is in Recently deleted |
| `POST /api/v1/library/empty-trash` | `{}` | 200 and the library |

Purge is the desktop's "Delete permanently" (`Library::purge`), step for step:
- It removes the board's `.vellum`, then the `-wal` and `-shm` beside it.
- It takes the board out of starred, Recently deleted and every folder in `library.json`, and keeps every other key.
- It releases the board's ownership and sharing records, so a later board with the same name starts fresh.
- Pictures stay in the blob store, as they do on the desktop.

Only a board in Recently deleted can be purged. If the file cannot be removed, the answer is 500 and nothing else changes. Empty does the same for every board in Recently deleted. A board that will not go is logged and stays there.

This is the one place velmd removes a file. `tests/rule_zero.rs` allows the removal in `library_api::remove_board` only, and fails on any other.

Boards that an older velmd hid instead (listed in `boards/purged.log`, files kept) stay hidden with their files. Nothing writes that log any more.

**Preferences** (the desktop's own switches, in `library.json`)

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/v1/preferences` | - | `{"link_previews","align_objects","snap_to_grid","minimap","revision"}` and `ETag` |
| `POST /api/v1/preferences` | JSON, any of the four: `true`, `false`, or `null` for the default; optional `If-Match` | the same shape and the new `ETag`; 409 if the revision changed |
| `GET /api/v1/boards/{id}/start-view` | - | `{"camera":[x,y,zoom]}` or `{"camera":null}` |
| `POST /api/v1/boards/{id}/start-view` | `{"camera":[x,y,zoom]}` (finite, zoom > 0) or `{"camera":null}` | the same shape |

The defaults are the desktop's: link previews on, align objects on, snap to grid off, minimap
off. A key that is missing or not a boolean reads as its default, and `null` removes it. A start
view is stored as the desktop stores it, `{"board":"<id>.vellum","camera":[…]}` in
`start_views`, one per board. Writes need a person who may file (403 otherwise); the revision is
the library's, so a filing write after a preference write needs a fresh read. A board the
caller cannot see is 404. Unknown keys, a non-boolean or a bad camera are 400.

**Search**

| Method and path | Answer |
| --- | --- |
| `GET /api/v1/search?q=<text>&limit=<1..200, default 50>` | `{"results":[{"board","title","item","kind","where","excerpt","frame","x","y","w","h"}],"searched","partial"}` |

`q` takes `%20` or `+` for a space. It is the web find bar's own search over every board, with
trashed and purged boards left out.

**Pictures**

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/v1/blobs/{hash}` | - | the bytes |
| `POST /api/v1/blobs/{hash}` | `application/octet-stream`, at most 64 MiB | `{"hash"}` (the bytes must hash to `{hash}`) |
| `POST /api/v1/blobs/missing` | JSON array of hashes, at most 8,000 | the ones not stored yet |

**Miro**

| Method and path | Body | Answer |
| --- | --- | --- |
| `POST /api/v1/archives` | one `.rtb`, octet-stream, at most 1 GiB | `{"id","boards":[{"name","id"}],"bytes"}` |
| `GET /api/v1/archives` | - | `{"archives":[{"id","boards","bytes","added"}]}` |
| `POST /api/v1/import[?title=<name>]` | the clipboard HTML, at most 8 MiB | `{"id","title","items","degraded","assets_recovered","missing_assets","source_board_id","archive_matched"}` |
| `POST /api/v1/import/convert` | the clipboard HTML | the board's snapshot bytes, with the summary in the `X-Velm-Import` header; no board is created |
| `POST /api/v1/import/peek` | the clipboard HTML | `{"miro":true,"board_id","name","widgets"}` or `{"miro":false}`; writes nothing |

Imports find pictures through every held backup.

**Link cards** (sidecar only)

| Method and path | Answer |
| --- | --- |
| `GET /api/v1/link-preview?url=<percent-encoded http(s) URL>[&image=1]` | `{"url","title","description","provider","thumbnail","favicon"}` |

`thumbnail` and `favicon` are blob hashes. A page that cannot be fetched answers the offline
card. A server that is not a sidecar answers 404, because the route fetches whatever address it
is given.

With **Fetch link previews** off (`"link_previews": false`, see **Preferences**) the route makes
no network request at all and answers 200 with the offline card: `url`, `provider` (the host, or
an IP address with its port as the address bar writes it, such as `127.0.0.1:8080`), and every
other field `null`. The tab stops asking while the switch is off.

**Fonts** (sidecar only)

| Method and path | Answer |
| --- | --- |
| `GET /api/v1/fonts?chars=<percent-encoded UTF-8>[&bold=0\|1]` | `{"faces":[{"id","family","weight","italic","drawn","bytes"}]}` |
| `GET /api/v1/fonts/{id}` | one face, `font/sfnt`, `Cache-Control: private, max-age=31536000, immutable` |

The faces the desktop would draw those characters in when the tab's own fonts lack them (Arabic,
Hebrew, Chinese, Japanese, Korean, Thai, Devanagari, emoji…): every face the desktop draws one of
the characters' scripts with, and a last-resort face only for characters none of those maps. The
list ignores spaces and joiners, reads at most 256 distinct characters, and is empty for text
the tab can draw already. `drawn: true` is a colour face whose glyphs the tab draws
itself: the file then carries the metrics only.

An `id` is 16 lowercase hex digits naming one face that a list answered, from one installed font
file; never a path. One face of a collection is served, never the whole file. Anything else is
404 `no such font`. 400: no `chars`, `chars` over 4 KiB once decoded, or `bold` other than
`0`/`1` (`true`/`false` are read too). A server
that is not a sidecar answers 404: these are the machine's licensed fonts, for the person at it.

**Export**

`GET /api/v1/boards/{id}/export` has the same gate as `/snapshot` and is read-only: it does
not save and takes no restore point.

| Ask | Answer |
| --- | --- |
| `format=svg` | `image/svg+xml`: the desktop's own SVG export of the board, byte for byte |
| `format=pdf` | `application/pdf`: one page a frame, written through the same door as the desktop's and the tab's PDF (`vellum_project::pictured::pdf`). A line no embedded face can set (Arabic, Hebrew, Thai, Devanagari, CJK, emoji) is a 400 dpi picture with its words invisible over it, so it can still be searched and copied. A board whose words hold a character past U+00FF embeds the bundled Inter, as the tab does, so Turkish, Polish, Greek and Cyrillic stay text; a Latin-1 board gets the desktop's bytes |
| `format=png[&scale=s]` | `image/png`: that SVG drawn on the CPU by resvg over the board's colour (the light canvas if it has none), `s` pixels a board unit (default 2), within 8192 px a side and 20 MP |
| `&frame=<item id>` | only that frame and what is in it |

Every 200 carries `Content-Disposition: attachment` (the board's title as the file name) and
`Content-Security-Policy: sandbox; default-src 'none'; …`, so an SVG opened from this origin
runs no script.

| Status | Line (`text/plain`) |
| --- | --- |
| 400 | `say format=svg, format=png or format=pdf` · `scale is a number from 0.25 to 4` · `scale is for format=png only` · `that is not an item id` |
| 404 | `no such board` · `that board holds no snapshot` · `no such frame` (unknown, or not a frame) |
| 409 | `there is nothing on this board to export` · `this board has no frames, and a PDF is one page per frame` |

velmd links no GPU code for this: the PNG never touches the canvas renderer, so it does not
draw the board's dot or line pattern. Only the pictures inside the SVG are read: no other file
is ever opened, whatever an `href` names.

## Platforms

- **macOS:** built, and every test runs here against the real binary.
- **Windows:** `cargo clippy --target x86_64-pc-windows-msvc -p velmd -p vellum-store
  --all-targets` passes with no warnings. Because there is no MSVC toolchain here, it ran with a
  stub C compiler and archiver: the C in `ring` and in bundled SQLite was not compiled, and
  nothing was linked. Not run on Windows: the tests, the console-event handler, the process-handle
  parent watch, `LockFileEx`, and the closed-pipe behaviour.
- **Linux:** the Unix code paths are shared with macOS. `cargo check --tests` and clippy
  `--all-targets -D warnings` for `x86_64-unknown-linux-gnu` pass (same stub toolchain, nothing
  linked). The four tests that compare with the desktop app do not build there (the desktop does
  not support Linux); nothing was run on Linux.
