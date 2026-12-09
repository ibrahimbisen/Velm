# VB: velmd as an embeddable sidecar

Stream VB owns `crates/velmd/**`, `crates/vellum-store/**` (only where velmd needs it), and the
root `Cargo.toml` and `Cargo.lock`. The contract for hosts is in `docs/embed/sidecar.md`.
Nothing is committed: the manager commits. New files are staged by explicit path.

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
   - Library: `revision`, `ETag` and `If-Match` with 409; purge and empty-trash, which hide a
     board and keep its file; duplicate.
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
6. **Windows:** `cargo clippy --target x86_64-pc-windows-msvc -p velmd -p vellum-store
   --all-targets` passes with no warnings. It used a stub C toolchain (see How to test).
7. **Tests:**
   - `crates/velmd/tests/sidecar.rs`: 25 tests, each spawning the real binary.
   - They cover: the ready line, the token, Host, CORS and PNA, stdin, parent and SIGTERM stops,
     the shutdown route, an in-flight drain, exits 64 and 75, a taken port, killed apps and
     closed pipes, the library, purge, duplicate, history, search, the Miro routes, link
     preview, and the old-schema fix over HTTP.
   - Unit tests in every module, and new `vellum-store` tests.
   - The closed-pipe tests were checked to fail with the old `eprintln!`.

## Next

- **Board export route** (VE's `GET /api/v1/boards/{id}/export`): accepted in shape, not built.
  It waits on a manager decision (coordination.md, VB 16:57). Once decided, it is about an hour of
  work in velmd.
- Run the velmd tests on a real Windows machine or in CI. Only the compile was checked here.
- Optional hardening: refuse `?token=` in sidecar mode. The embed never uses it
  (`protocol.md`), but the standalone pages do on a normal server. Ask VA first.

## Open problems

- **Needs owners outside VB** (coordination.md, VB 16:57):
  - The desktop's filing push (`vellum-app/src/push.rs`) replaces the web's folder, star and
    trash edits. velmd answers 409 once the push sends `If-Match`.
  - `vellum-project/src/words.rs` is included into velmd by `#[path]`.
  - `vellum-link` resolves a root-relative `og:image` or icon to `https://host/path`, losing an
    http scheme or a non-default port.
  - `vellum-render` `glass_budget::the_flat_fallback_is_cheaper_than_the_material` fails on
    this Mac at HEAD (the GPU time reads 0.0 µs).
- **Purge hides; it does not delete.** RULE ZERO forbids removing a file, so a purged board's
  file stays in `<DIR>/boards` and disappears from every route.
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
. ~/.cargo/env
cd ~/Developer/velm
~/Developer/velm-lock.sh cargo test -p velmd -p vellum-store
~/Developer/velm-lock.sh cargo clippy -p velmd -p vellum-store --all-targets
~/Developer/velm-lock.sh cargo test --workspace --no-fail-fast    # the whole workspace
```

Run one by hand. Any temp folder works, but never the native app's folder (velmd refuses it):

```sh
VELMD_TOKEN=$(openssl rand -hex 32) ~/Developer/.cargo-target-velm/debug/velmd serve \
  --sidecar --data-dir /tmp/velm-try --app-origin http://localhost:5173 --no-stdin-watch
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
  cargo clippy --target x86_64-pc-windows-msvc -p velmd -p vellum-store --all-targets
```

`~/Developer/.cargo-target-velm-wincheck` (about 550 MB) holds only that check and can be deleted.
