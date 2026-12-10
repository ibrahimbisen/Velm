# VB: velmd as an embeddable sidecar

Stream VB owns `crates/velmd/**`, `crates/vellum-store/**`, `crates/vellum-link/**`,
`crates/vellum-words/**`, `crates/vellum-app/src/push.rs` (and the filing lines in
`library.rs`/`actions.rs` it needs), and the root `Cargo.toml` and `Cargo.lock`; and, routed by
the manager, RULES.md's Rule Zero bullet on Delete and `docs/08-web.md` §4 and "The filing". The
contract for hosts is in `docs/embed/sidecar.md`. Items 8-17 are VB2's (the manager's decisions
1-5 and the requests that came through coordination.md).

**Since 2026-12-10 (new Mac, `$OBC/velm`)** VB also owns the Velm-side files of the finished
workers VNATIVE, VWEB, VG, VP-ARRANGE2, VP-VIEW, VB2 and QA-VELM2 (so `docs/embed/qa-velm.md`,
the native crates, and the web client except what VA claimed in coordination.md). VB commits its
own paths itself (`git commit -- <paths>`), and never pushes.

## Done

1. **rusqlite 0.39 → 0.43** (libsqlite3-sys 0.40) for the whole workspace. This is the version
   Open Bot Code links, and two `libsqlite3-sys` versions cannot be linked into one binary. The
   SQLite file format does not change. `cargo test --workspace` builds everything (native app
   included) and passes, except for one GPU-timing test in `vellum-render`. That test fails at
   HEAD too, which I checked on a clean `git archive HEAD` (see Open problems).
2. **Sidecar mode** (`lifecycle.rs`, `serve.rs`, `main.rs`):
   - `--sidecar --data-dir --port 0`, and JSON ready, error and stopped lines on stdout.
   - The token comes from `VELMD_TOKEN` only, has at least 32 characters, and is required on
     every API route.
   - `--app-origin`: a list, exact match. A Private Network Access preflight is answered for
     listed origins only.
   - Host guard (421) against DNS rebinding. Accounts are off.
   - It stops on stdin EOF, on `--parent-pid` (and on re-parenting on Unix), on signals and
     Windows console events, and on `POST /api/v1/shutdown`.
   - One writer per folder: an OS lock, exit 75.
   - Exit codes 0, 64, 75 and 1.
   - Logging never panics on a closed pipe (`elog!`/`out!`). This was VC's request: before it,
     a parent's death could panic a request while it held the board lock.
3. **Health** answers `pid`, `mode` and `api` (2).
   **Graceful stop:** running requests get 5 s, then the board, records and accounts locks are
   held while the process ends. velmd keeps no unsaved board state: each write is one committed
   transaction.
4. **Routes for parity**, every one behind the token and the visibility rule:
   - Library: `revision`, `ETag` and `If-Match` with 409; purge and empty-trash (now the
     desktop's Delete permanently, item 12); duplicate.
   - History: list, read a point, and add a labelled point. `/sync` and rename take automatic
     points on the desktop's schedule. A label asked for over an automatic point with the same
     state promotes that point.
   - Content search across boards: the web find bar's own index, with a cache, leaving out
     trashed and purged boards.
   - Miro: backups (`.rtb`) are stored and used by every import. Also `import/convert` and
     `import/peek`.
   - Link-card previews (sidecar only).
   - `font/woff2` as a content type.
5. **vellum-store fixes:**
   - VE's bug: a load stamped an old-schema board with a commit that was never saved, so later
     edits were acknowledged and then lost. This hit the native app too. `load` and `recover` now
     write the stamped snapshot back in the same transaction.
   - `label_restore_point`.
   - `/sync` logs when a delta leaves operations pending.
6. **Windows and Linux compile checks** (re-run after items 8-15, with `-D warnings`):
   `cargo clippy --target x86_64-pc-windows-msvc -p velmd -p vellum-store -p vellum-link
   -p vellum-words --all-targets` passes, and so does the same for `x86_64-unknown-linux-gnu`
   (velmd's tests there since item 17). Both checks use a stub C toolchain (see How to test).
7. **Tests:**
   - `crates/velmd/tests/sidecar.rs`: 38 tests now, each spawning the real binary.
   - They cover: the ready line, the token, Host, CORS and PNA, stdin, parent and SIGTERM stops,
     the shutdown route, an in-flight drain, exits 64 and 75, a taken port, killed apps and
     closed pipes, the library, purge, duplicate, history, search, the Miro routes, link
     preview, and the old-schema fix over HTTP.
   - Unit tests in every module, and new `vellum-store` tests.
   - The closed-pipe tests were checked to fail with the old `eprintln!`.
8. **Export without a GPU** (decision 1): `GET /api/v1/boards/{id}/export?format=svg|png|pdf`.
   SVG and PDF are the desktop's own export code (`vellum-export`, through `vellum-project`'s
   adapter built without its `gpu` feature; the colour and texture values it shares with the
   renderer moved into the GPU-free `vellum-paint`), so velmd links no wgpu
   (`cargo tree -p velmd -e normal -i wgpu` finds nothing). PNG is that SVG drawn on the CPU by
   `resvg` 0.51 / `tiny-skia` (Apache-2.0 OR MIT / BSD-3-Clause). The tests compare the route's
   bytes with what the desktop writes for the same board (`vellum-app` is a dev-dependency only).
9. **`vellum-words`** (decision 3): the word index that search uses is a GPU-free crate. velmd
   depends on it instead of including `vellum-project/src/words.rs` by `#[path]`; the native app
   and the web build use the same crate.
10. **`vellum-link`** (decision 4): a root-relative picture or icon keeps the page's scheme and
    port (`http://`, `:8080`). QA-7: a link to an IP address is named after the host and port as
    the address bar writes them (`127.0.0.1:8080`, `[::1]:3000`; `0x7f.1` is `127.0.0.1`), not
    after one octet. `tests/qa_provider_ip_host.rs` is un-ignored.
11. **Filing that merges** (decision 2): the desktop's push used to replace the server's filing
    and undo the tab's edits. `vellum_store::filing::merge` is a three-way merge, field by field
    (each board's folder, star and trash time; each folder's existence and pin): a change on one
    side is kept, and a conflict goes to the later writer. A folder deleted on one side stays
    deleted; a folder renamed on one side keeps the boards only the other side knows.
    - Desktop (`push.rs`): a round reads `GET /api/v1/library`, merges against a per-server base
      (`remote-filing.json`), applies the result on the main thread
      (`Library::apply_filing`) and writes with `If-Match`; a 409 reads and merges again. Rounds
      run on a library change, after a push run, and every 30 s, so the tab's filing reaches the
      Mac. One request at a time, none during a push run; a refused session waits for a change.
    - velmd: a push without `If-Match` (older desktops) is merged against the previous such
      push, kept as `last_push` in `library.json`.
    - Tests with both writers: `push::tests` (a loopback stub drives the frame loop through a
      409), `tests/sidecar.rs` `the_desktop_and_a_tab_file_boards_without_undoing_each_other` and
      `an_older_desktops_push_keeps_what_a_tab_filed`, and unit tests in `vellum_store::filing`
      and `library_api`.
12. **Delete permanently** (decision 5) removes the board as the desktop's `Library::purge`
    does: the `.vellum`, then its `-wal` and `-shm`; blobs stay, as on the desktop (they are not
    reference counted there either). Only a board already in Recently deleted, only for a person
    who may file. `library_api::remove_board` is the one removal; `tests/rule_zero.rs` allows that
    address only. `BoardDb::open_existing` never creates a file, so a board deleted between a
    listing and an open is not recreated empty.
13. **Fonts for the tab** (VNATIVE's QA-4 spec): `GET /api/v1/fonts?chars=` lists the faces the
    desktop would draw missing characters in, `GET /api/v1/fonts/{id}` serves one face (never a
    path, one face of a collection, sidecar only, token-gated). Tests check the answers against
    the desktop's own engine and load each face into a bundle-only engine.
14. **Preferences** (VP-VIEW's spec): `GET/POST /api/v1/preferences` (the four desktop switches,
    `If-Match`) and `GET/POST /api/v1/boards/{id}/start-view`, stored as the desktop stores them.
    With "Fetch link previews" off, `/api/v1/link-preview` makes no request and answers the
    offline card (a loopback site counts the connections in the test).
15. **`Cargo.lock`** back in step after `vellum-text` gained `unicode-script` (one line);
    `scripts/build-web.sh` and `cargo test --workspace --locked` pass.
16. **The tab's feature set and the docs:** `cargo test -p vellum-link --no-default-features`
    (the tab's build) failed on the crate's own doctest, which called `fetch`; the example now
    runs its offline line in both builds and keeps the fetch behind `net`.
    `RUSTDOCFLAGS="-D warnings" cargo doc` is clean for velmd, vellum-store, vellum-link and
    vellum-words, with and without `net` (twelve stale, private or ambiguous doc links fixed).
17. **Docs and Linux** (routed by the manager after the pause):
    - RULES.md's Rule Zero bullet and `docs/08-web.md` §4 now say what velmd does: a board is
      removed only by a person's confirmed *Delete permanently* or *Empty Recently deleted*,
      through `library_api::remove_board`, exactly as `Library::purge` does, and
      `tests/rule_zero.rs` holds that to one address. "The filing" describes the merge rounds.
    - velmd's tests build for Linux. `vellum-app` is a dev-dependency only where the desktop app
      builds (macOS, and Windows, which it compiles for); Velm's desktop does not support Linux,
      and there the workspace's `rfd` has no backend. The four tests that compare with the desktop
      (the filing test with both writers, and `against_the_desktop`'s three export tests) carry
      the same `cfg`; every other velmd test runs on Linux. Checked: `cargo check --tests` and
      clippy `--all-targets -D warnings` for Linux and Windows, and natively clippy and
      `cargo test -p velmd` (198 unit, 4 Rule Zero and 37 sidecar tests, as before).

18. **Resumed 2026-12-10 (new Mac, `$OBC/velm`).** Every open request to VB in
    `coordination.md` was already built; each was checked at HEAD and marked [DONE] with its
    commit: the export route (52b9812, PDF door 8677447), the desktop's filing merge
    (`push.rs` 747aeac, `vellum_store::filing` 4604ed3), `vellum-words` (52b9812), the
    `vellum-link` addresses and QA-7 (fb0c009, 5e76095), the schema-1 stamp (52b9812), and
    VNATIVE's `snap.rs` move (3e6793b, no `gpu` gate, no `#[path]` include left).
    - Fixed: two `accounts` rate-limit tests failed under load. The username is stamped before
      the password is verified, and a debug verify on a busy machine took over a second, so the
      "at once" second attempt came after the interval. The tests now move the stamp to "now"
      after asserting it exists (`stamped_just_now`), so they still fail when nothing is stamped.
    - `sidecar.md`: the PDF row says the shared door (pictured lines with invisible words, Inter
      for text past U+00FF); the Linux line says what was checked.
    - Runs: velmd 198 unit, 38 sidecar (1 ignored), 4 Rule Zero; vellum-store 128; vellum-link
      37; vellum-words 4; `vellum-app` `push::` 23; `vellum-project` `snap::` 16; clippy
      `-D warnings` clean for velmd, vellum-store, vellum-link, vellum-words.

19. **QA, the workspace and Windows (2026-12-10).**
    - **QA (`qa-velm.md`).** Every bug is fixed. QA-2 was the last open one: OBC sends
      `files: "host"` and saves the file itself, and `qa_wkwebview.mjs` run `vd` (OBC's own
      `connectVelmFrame`) now proves it in WKWebView. The harness had no save call in its host,
      so it could not see the fix (2937b46). QA-6 is confirmed in WebKit, and QA-12 was
      re-checked in Chromium. Parity is 75 yes and 1 n/a of 76. All suites pass: node 226,
      e2e, tools 36, structured 17, arrange 31, vp_view 30, io, qa_velm2 19, WKWebView 37.
      The e2e ran in Brave 158 (Chromium 158, temporary profile), because this Mac has no
      Google Chrome. Coordination entries of the finished workers are closed (59bf90b).
    - **Purge** now also drops the board's start view, in velmd and on the desktop (550afaa).
    - **Workspace.** `cargo test --workspace`: 3199 passed, 1 failed. The failure was
      `vellum-text` `an_italic_span_never_escapes_its_family`: this Mac has Inter's own italic
      installed, and the test assumed no machine does. The test now accepts the family's
      designed italic, with no extra lean (2a0febd). Re-run after all changes: 3200 passed,
      0 failed, 4 ignored. Clippy `--workspace --all-targets -D warnings` is clean, and so is
      wasm32 clippy of vellum-web.
    - **Windows.** This Mac has mingw-w64, so the gnu target compiles the C code for real. Both
      checks pass: `cargo clippy --target x86_64-pc-windows-gnu --workspace --exclude vellum-web
      --all-targets -- -D warnings`, and `cargo test --no-run --target x86_64-pc-windows-gnu
      -p velmd` (velmd and its three test binaries link to `.exe`). Nothing ran on Windows.

## Next

- **Windows, what is left** (Mac and Windows first is the decision):
  - Run the linked test binaries on Windows (the PC in OBC's HANDOFF, or CI): `velmd` unit,
    `sidecar.rs` (spawns the real `velmd.exe`), `rule_zero.rs`. Not run: the console Ctrl
    handler, the parent-process handle watch, `LockFileEx` on `velmd.lock`, a write to a closed
    pipe, and the font routes over `C:\Windows\Fonts` (`.ttc` cuts, Segoe UI Emoji as COLR).
  - The OBC Windows build is MSVC. The gnu check covers the Rust and the C. It does not cover
    MSVC's linker, or `ring`/SQLite built by `cl.exe`.
  - The web bundle in WebView2 has not been run at all. To check there: Tauri's origin
    `http://tauri.localhost` is in velmd's `--app-origin` list, but Chromium's Local Network
    Access toward `127.0.0.1` from that origin is untested. Ctrl replaces ⌘ in the key handling
    (`commands.js` `isMacPlatform`/`chordMatches`), which only unit tests cover, never a real
    Windows key event. Fonts are fetched from velmd, so Windows faces are untested. Downloads
    go through `files: "host"` (OBC's save panel), which needs no WebView2 download policy.
- The desktop's PDF could embed Inter for text past U+00FF, as velmd and the tab do (VA 23:55
  suggestion): Turkish, Polish, Greek and Cyrillic would then stay text, not pictures.
- Optional: a `POST /api/v1/library` over a `library.json` that will not parse writes the three
  filing keys over it, so the desktop-only keys in it are lost (QA-VELM2, "Noted, not bugs").
  The desktop's `Library::open` does the same, so it is parity; keeping a copy of the unreadable
  file first would be the fix for both.
- Optional hardening: refuse `?token=` in sidecar mode. The embed never uses it
  (`protocol.md`), but the standalone pages do on a normal server. Ask VA first.

## Open problems

- `vellum-render` `glass_budget::the_flat_fallback_is_cheaper_than_the_material` fails on this
  Mac at HEAD (the GPU time reads 0.0 µs). Not VB's.
- **The first filing merge has no base.** The first round of a desktop from this build, and the
  first push without `If-Match` that velmd sees, merge against nothing: nothing either side holds
  is dropped, so a star or a folder that one side removed since the last push can come back once.
  From then on the bases make every merge exact.
- **A conflict goes to the later writer, per field.** Both sides moving the same board to
  different folders between two rounds keeps the desktop's move (on the desktop's round) or the
  push's (on the server). One side deleting a folder while the other moves a board into it
  leaves that board in no folder.
- **On Linux the desktop comparisons do not run** (item 17): the export's byte-for-byte checks
  and the two-writer filing test need the desktop app, which does not build there.
- **Ports:** the native app keys remote boards by server URL, so OBC reuses its last port. VC
  does this in `velm-host`.
- **Electron CSP:** `connect-src` must allow `http://127.0.0.1:*`. This is the Electron owner's
  change.
- **Not verified here:**
  - velmd running on Windows: the console handler, the process-handle watch, `LockFileEx`, and
    a write to a closed pipe.
  - Real Electron and Tauri hosts: the origins, and Chromium's Private or Local Network Access
    behaviour toward `127.0.0.1`.
  - The cost of opening every held archive on every import, with many large backups.
- **Search cache:** it is keyed by board modified time (ms), item count and title. Two saves in
  the same millisecond that keep the count and title would serve the older index until the next
  change. This is unlikely, and has no effect beyond a stale hit.

## How to test

```sh
. /Users/ibrahimbisen/OBC-Finish/tools/env.sh
cd $OBC/velm
$OBC/tools/heavy.sh cargo test -p velmd -p vellum-store -p vellum-link -p vellum-words --no-fail-fast
$OBC/tools/heavy.sh cargo clippy -p velmd -p vellum-store -p vellum-link -p vellum-words --all-targets -- -D warnings
$OBC/tools/heavy.sh cargo test -p vellum-app --lib push::     # the desktop's filing rounds
# Windows (mingw-w64 from Homebrew compiles the C; nothing runs)
$OBC/tools/heavy.sh cargo clippy --target x86_64-pc-windows-gnu --workspace --exclude vellum-web --all-targets -- -D warnings
$OBC/tools/heavy.sh cargo test --no-run --target x86_64-pc-windows-gnu -p velmd
# the browser suites (Brave stands in for Chrome; throwaway folders under $OBC/data/velm-vb)
B="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
TMPDIR=$OBC/data/velm-vb/tmp $OBC/tools/heavy.sh node web/tests/e2e.mjs --velmd <velmd> --chrome "$B" --dist <copy of web/dist>
#   same for tools, structured, arrange, vp_view, io, qa_velm2 (.e2e.mjs)
TMPDIR=$OBC/data/velm-vb/tmp $OBC/tools/heavy.sh node web/tests/qa_wkwebview.mjs --velmd <velmd> --dist <copy> --obc $OBC/repo --only tauri,vd,ready,export
$OBC/tools/heavy.sh cargo test --workspace --no-fail-fast       # the whole workspace
# the tab's feature set, and the docs
$OBC/tools/heavy.sh cargo test -p vellum-link --no-default-features
$OBC/tools/heavy.sh env RUSTDOCFLAGS="-D warnings" cargo doc --no-deps -p velmd \
  -p vellum-store -p vellum-link -p vellum-words
```

Run one by hand. Any temp folder works, but never the native app's folder (velmd refuses it):

```sh
VELMD_TOKEN=$(openssl rand -hex 32) $OBC/target/velm/debug/velmd serve \
  --sidecar --data-dir $OBC/data/velm-vb/try --app-origin http://localhost:5173 --no-stdin-watch
# stdout: {"velmd":"ready","port":…}; stop it with Ctrl-C, or POST /api/v1/shutdown with the token
```

Windows check without MSVC (check only: the C code is not compiled and nothing is linked).
Put two stub scripts somewhere, then point the target's C compiler and archiver at them:

```sh
# stubcc: writes an empty file at the path after -o (or /Fo), exits 0
# stubar: creates the archive named by -out:/OUT: (lib.exe style) or by its 2nd argument
rustup target add x86_64-pc-windows-msvc
~/Developer/velm-lock.sh env CARGO_TARGET_DIR=$HOME/Developer/.cargo-target-velm-wincheck \
  CC_x86_64_pc_windows_msvc=<dir>/stubcc CXX_x86_64_pc_windows_msvc=<dir>/stubcc \
  AR_x86_64_pc_windows_msvc=<dir>/stubar \
  cargo clippy --target x86_64-pc-windows-msvc -p velmd -p vellum-store -p vellum-link \
  -p vellum-words --all-targets -- -D warnings
```

Linux is the same with `x86_64-unknown-linux-gnu` in the variable names and the target.

`~/Developer/.cargo-target-velm-wincheck` (about 2.2 GB with both targets) holds only these
checks and can be deleted.
