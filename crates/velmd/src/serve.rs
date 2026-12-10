//! The board server.
//!
//! ⚠ **It said "the read-only board server" for as long as it was one, and kept saying it
//! through `/sync` and three more.** A dozen routes write now. What is still true — and is the
//! sentence the old title was reaching for — is that **none of them can destroy a board**;
//! that is stated properly under RULE ZERO below rather than compressed into a title that
//! goes stale the next time a verb is added.
//!
//! Serves three things over one origin: the wasm client, the boards it reads, and the
//! pictures on them. One origin is the whole hosting decision — it is what makes mixed
//! content, Private Network Access and CORS all stop applying at once, and it means the
//! person running this needs one domain and one certificate rather than two of each.
//!
//! # 🛑 RULE ZERO
//!
//! **Nothing here removes a file, and nothing here can destroy a board.** These routes write,
//! and each is safe for its own reason rather than by a shared rule:
//!
//! - `POST /api/v1/boards/{id}/sync` **merges** a Loro update, so it can add and cannot
//!   remove what it did not add — and `sync.rs` takes a labelled restore point before the
//!   first change a board ever receives from the web, which makes even a merge reversible.
//! - `POST /api/v1/import` and `POST /api/v1/boards` only ever **create**, at a stem nothing
//!   is using, claimed with `create_new` — `O_CREAT | O_EXCL`, so the kernel refuses rather
//!   than this program having to remember. See `manage.rs` for why landing on an existing
//!   board would be worse than truncating one.
//! - `POST /api/v1/boards/{id}/rename` changes a **title inside a document**. No file is ever
//!   renamed: `.vellum` is what `BoardDb::open` insists on, and a board's id in this API *is*
//!   its file stem, so renaming the file would 404 every tab already open on it.
//! - `POST /api/v1/blobs/{hash}` stores a picture under **a name that is a function of its
//!   own content**, so the only file it can land on is one holding identical bytes, and every
//!   path that could touch that one declines. See `blobs.rs` for the argument in full.
//!   `POST /api/v1/archives` (a Miro backup) and `GET /api/v1/link-preview` (a card's
//!   pictures, sidecar only) store into the same content-addressed store the same way;
//!   `archives.rs` also keeps its own list, `archives.json`.
//! - `POST /api/v1/boards/{id}/duplicate` **creates** a new board, claimed with `create_new`
//!   like the two above, and copies into it with SQLite's `VACUUM INTO`, which refuses a
//!   target that holds anything. The original is only read.
//! - `POST /api/v1/boards/{id}/history` adds a **restore point** inside the board's own file;
//!   `/sync` adds automatic ones on the desktop's schedule. Neither touches the document.
//! - `POST /api/v1/library` rewrites the **filing** (`library.json`: folders, stars, Recently
//!   deleted), never a board.
//! - `POST /api/v1/boards/{id}/purge` and `/api/v1/library/empty-trash` **delete a board
//!   permanently**, as the desktop's `Library::purge` does: only one already in Recently
//!   deleted, for a person who may file, its `.vellum` and then its `-wal` and `-shm`. Its
//!   pictures stay: a blob is never removed. That is the one removal in this crate,
//!   `library_api::remove_board`. See `library_api.rs`.
//! - `POST /api/v1/preferences` and `/api/v1/boards/{id}/start-view` write the desktop's own
//!   preference keys in `library.json`. See `prefs.rs`.
//! - `POST /api/v1/shutdown` (sidecar only) stops the server the same orderly way a signal
//!   does: every board write in flight finishes first.
//!
//! No other route can remove anything, and `tests/rule_zero.rs` greps this file along with the
//! rest of the crate for any call that could unlink or move one, outside that one function.
//!
//! But read-only in the HTTP sense is not the whole promise, and this is the part worth
//! being precise about: [`vellum_store::BoardDb::open`] **is not a read-only open**. It runs
//! `CREATE TABLE IF NOT EXISTS`, it may bump `user_version`, and WAL mode writes a `-wal`
//! sidecar beside the board. So serving a directory is not a passive act.
//!
//! ⚠ **Point `--data` at a copy. Never at `~/Library/Application Support/Vellum/boards`.**
//! Two live SQLite writers over one board file is the one thing that actually corrupts one,
//! and the desktop app is the other writer. The startup banner says so every time it runs,
//! and [`refuse_live_data`] makes the specific mistake impossible rather than discouraged.
//!
//! # Why a hand-rolled server rather than a framework
//!
//! `vellum-store` is entirely blocking, so an async framework would mean `spawn_blocking`
//! around every store call to buy concurrency that two devices never need. This is a
//! blocking `TcpListener` with a bounded thread pool and `httparse`, which is already in
//! `Cargo.lock` by way of `ureq` — so the whole server costs no new entry in the lock file.
//!
//! # Authentication
//!
//! A bearer token, compared in constant time, required for everything but the health route.
//! It is not optional on a public address: [`check_exposure`] refuses to listen on anything but
//! loopback without one, because the alternative is ~58 irreplaceable boards on the open
//! internet behind a URL somebody could guess.

use std::collections::BTreeMap;
use std::io::{BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::lifecycle::{self, Fatal, Shutdown, say};
use crate::{accounts, archives, blobs, history, library_api, manage, paste, prefs, sync};
use vellum_store::{BlobStore, BoardDb, Hash, list_boards};

/// How many connections are served at once.
///
/// Small on purpose. Each one may open a board with SQLite, and the audience is a person
/// with a laptop and a tablet — not a crowd. The bound is what stops a burst of requests
/// becoming a thread per request on a small server.
const MAX_CONNECTIONS: usize = 16;

/// The largest request head this will read before giving up.
///
/// A request line and its headers; there are no request bodies here, because every route is
/// a `GET`. Without a cap, a connection that sends header bytes forever is a memory leak
/// wearing a request's clothes.
const MAX_HEAD: usize = 16 * 1024;

/// How long a client has to finish sending its request head.
///
/// ⚠ A **wall-clock deadline**, not the per-read timeout beside it, and the difference is a
/// denial of service. `read_head` reads a byte at a time, so a 15-second *read* timeout is
/// reset by every byte: one byte every fourteen seconds holds a connection for
/// `MAX_HEAD × 14s` — about sixty-three hours — and sixteen such sockets, at a little over a
/// byte a second between them, take every slot this server has. No token is needed, because
/// none of it gets as far as the gate.
const HEAD_DEADLINE: std::time::Duration = std::time::Duration::from_secs(10);

/// How long a stop waits for the requests already running to finish.
///
/// Open Bot Code waits eight seconds after asking before it kills the process, so the drain
/// and the lock hand-over after it ([`LOCK_GRACE`]) together stay under that.
const DRAIN: Duration = Duration::from_secs(5);

/// How long a stop then waits for the board lock, after the drain.
const LOCK_GRACE: Duration = Duration::from_millis(1500);

/// The shortest token sidecar mode accepts. Open Bot Code sends 64 hex characters; 32 is the
/// floor below which a token stops being a secret worth the name.
pub const MIN_SIDECAR_TOKEN: usize = 32;

pub struct Config {
    pub data: PathBuf,
    pub blobs: PathBuf,
    pub web: Option<PathBuf>,
    pub addr: SocketAddr,
    pub token: Option<String>,
    /// The browser origins allowed to call this server from another origin, matched exactly
    /// against a request's `Origin` header.
    ///
    /// ⚠ **A list, and the answer names one of them — never `*` and never the list.** CORS
    /// allows exactly one origin in `Access-Control-Allow-Origin`, so the one the request came
    /// from is echoed when it is on the list and nothing is sent when it is not. Open Bot Code
    /// needs several at once: its packaged Electron app, its Tauri app on macOS and on Windows
    /// (which serialise their origins differently), and a development server.
    ///
    /// `null` is never accepted, whatever is configured: it is the origin of a sandboxed
    /// iframe, a `data:` URL and a file, so allowing it allows every one of them.
    pub app_origins: Vec<String>,
    /// Whether this server is reached over HTTPS, stated rather than guessed.
    ///
    /// ⚠ **It used to be inferred from a forwarding header, and that fails permissively on the
    /// most ordinary nginx config there is.** `location / { proxy_pass http://127.0.0.1:8787; }`
    /// sets none of `X-Forwarded-For`, `X-Real-IP` or `Forwarded` — nginx adds nothing on its
    /// own — so the peer looked like loopback, the guess said "not secure", and the session
    /// cookie for an HTTPS site went out **without `Secure`**. One plaintext request to the
    /// same host after that — a typo'd `http://`, an HSTS gap, an `<img src="http://…">` on
    /// any page — puts a credential for every board its owner can see on the wire in clear.
    ///
    /// A heuristic that carries a security decision has to fail closed, and this one could
    /// not: it cannot tell "no proxy" from "a quiet proxy". So it is a flag the operator sets,
    /// `--behind-https`, and the hosting instructions say to. Loopback development needs
    /// nothing, because a cookie without `Secure` is correct there.
    pub behind_https: bool,
    /// Create `data` and `blobs` when they are missing. Set by `--data-dir`, where velmd owns
    /// the layout; never by `--data`, where a typo must fail rather than become an empty
    /// library somewhere unexpected.
    pub create_folders: bool,
    /// Running as another program's child. See [`Sidecar`].
    pub sidecar: Option<Sidecar>,
    /// Stop when this process ends (`--parent-pid`).
    pub parent_pid: Option<u32>,
}

/// What changes when `velmd` runs inside another program (`velmd serve --sidecar`).
///
/// Open Bot Code starts it with a fresh random token and port, reads one JSON line from
/// stdout to learn the port, and expects it to stop when Open Bot Code does. So, in this mode:
///
/// - stdout carries the ready, error and stopped lines and nothing else (`lifecycle::say`);
/// - the bearer token is required for **every** `/api/v1/` route except health, with no
///   loopback exemption, and accounts, sessions, invites and sharing are off;
/// - only loopback is bound, and a request whose `Host` is not this loopback address and port
///   is refused, which is what stops a DNS-rebinding page from reaching it by a name;
/// - stdin reaching end-of-file stops the server (unless `watch_stdin` is off), and so does
///   the parent process ending;
/// - `POST /api/v1/shutdown` stops it.
#[derive(Debug, Clone)]
pub struct Sidecar {
    /// Stop when stdin reaches end-of-file. On unless `--no-stdin-watch`.
    pub watch_stdin: bool,
}

/// Everything a request handler needs, shared across connection threads.
pub(crate) struct Server {
    pub(crate) config: Config,
    /// One board opened at a time.
    ///
    /// Not a throughput decision — a correctness one. Two `BoardDb`s over one file is two
    /// SQLite connections to a database in WAL mode, which is legal and which this codebase
    /// has already been burned by once in the desktop app (`session.rs`: two `Editor`s over
    /// one file is two autosave threads). Serialising costs nothing at this scale.
    pub(crate) boards: Mutex<()>,
    /// Who may sign in, who is signed in, and which boards each of them may see.
    ///
    /// ⚠ **Additional to `config.token`, never a replacement for it.** The bearer token is what
    /// the desktop app's sync sends and what the wasm client fetches its board with, and
    /// neither has a cookie jar — so requiring a session would break sync on the user's Mac
    /// silently, which is the one way this change could cost them work.
    pub(crate) accounts: Mutex<crate::accounts::Accounts>,
    /// The server's own small records beside the boards — `library.json` and
    /// `archives.json`. Each is read, changed and written back whole, so two requests changing
    /// one must take turns or the second silently undoes the first. Also held by a stop, so the
    /// process never ends half way through writing one.
    pub(crate) records: Mutex<()>,
    /// The one switch every way of stopping pulls. See `lifecycle::Shutdown`.
    pub(crate) shutdown: Arc<Shutdown>,
    /// Each board's search index, kept between queries. See `search.rs`.
    pub(crate) search: Mutex<crate::search::Cache>,
    /// The shaper and the font database board exports are made with, built on the first
    /// export. See `export.rs`.
    pub(crate) export: crate::export::Kit,
    /// Where the listener is, once it exists.
    pub(crate) bound: Option<SocketAddr>,
}

thread_local! {
    /// Which of `Config::app_origins` the request on this thread came from, if any.
    ///
    /// A thread-local for the reason [`HEAD_ONLY`] is one: every response in this program goes
    /// through `respond`, which must echo the request's own origin, and threading it through
    /// the forty call sites would be forty chances to forget. One connection is one thread.
    static ORIGIN: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

impl Server {
    pub(crate) fn new(config: Config) -> Self {
        let accounts = Mutex::new(crate::accounts::Accounts::open(&config.data));
        Self {
            config,
            boards: Mutex::new(()),
            accounts,
            records: Mutex::new(()),
            shutdown: Shutdown::new(),
            search: Mutex::new(crate::search::Cache::default()),
            export: crate::export::Kit::new(),
            bound: None,
        }
    }

    /// Whether this server runs inside another program. See [`Sidecar`].
    pub(crate) fn sidecar(&self) -> bool {
        self.config.sidecar.is_some()
    }

    /// The port the listener really has — `--port 0` asks the system to choose one.
    pub(crate) fn bound_port(&self) -> u16 {
        self.bound.map_or(self.config.addr.port(), |bound| bound.port())
    }

    /// The allowed origin the request on this thread came from, for the CORS headers.
    ///
    /// `None` when it sent no `Origin`, or one that is not on the list — and then no CORS
    /// header is sent at all, which is how a browser is told no.
    pub(crate) fn origin(&self) -> Option<&str> {
        let at = ORIGIN.with(std::cell::Cell::get)?;
        self.config.app_origins.get(at).map(String::as_str)
    }
}

/// Which configured origin a request's `Origin` header names, exactly. `null` never matches.
fn matching_origin(allowed: &[String], sent: Option<&String>) -> Option<usize> {
    let sent = sent?.trim();
    if sent.is_empty() || sent == "null" {
        return None;
    }
    allowed.iter().position(|origin| origin == sent)
}

/// Whether `origin` is something a browser could send as an `Origin` header: a scheme, `://`,
/// a host and perhaps a port — no path, no query, no trailing slash, no whitespace. Checked at
/// start-up so a typo fails loudly instead of quietly matching nothing.
pub fn valid_origin(origin: &str) -> Result<(), String> {
    if origin == "null" || origin == "*" {
        return Err(format!("{origin:?} is not allowed as an app origin: it would admit any page"));
    }
    let Some((scheme, rest)) = origin.split_once("://") else {
        return Err(format!("{origin:?} is not an origin: expected scheme://host[:port]"));
    };
    let scheme_ok = scheme.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && scheme.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    if !scheme_ok {
        return Err(format!("{origin:?} has no valid scheme"));
    }
    if rest.is_empty()
        || rest.chars().any(|c| matches!(c, '/' | '?' | '#' | '@') || !c.is_ascii_graphic())
    {
        return Err(format!(
            "{origin:?} is not an origin: it must be exactly scheme://host[:port], with no path \
             or trailing slash"
        ));
    }
    if origin.chars().any(|c| c.is_ascii_uppercase()) {
        return Err(format!(
            "{origin:?} has capital letters, which no browser sends in an Origin header"
        ));
    }
    Ok(())
}

/// Runs the server until something asks it to stop.
///
/// The order is the contract with a host that reads stdout:
///
/// 1. arguments that cannot work are refused (`Fatal::usage`);
/// 2. the boards folder is locked, so a second `velmd` over it is refused (`Fatal::locked`);
/// 3. the port is bound (`Fatal::startup`, or `port-unavailable` for a port that is taken);
/// 4. in sidecar mode the ready line is printed — and not before the listener exists, so a
///    host that connects the moment it reads the line is never refused;
/// 5. requests are answered until a stop is asked for;
/// 6. the running requests are given [`DRAIN`] to finish, the board lock and the records lock
///    are taken so no write is cut in half, and the stopped line is printed.
pub fn run(config: Config) -> Result<(), Fatal> {
    // Before any other thread exists: on Unix the signal mask is inherited by every thread
    // started afterwards, which is the whole mechanism. See `lifecycle::watch_signals`.
    let shutdown = Shutdown::new();
    lifecycle::watch_signals(Arc::clone(&shutdown))
        .map_err(|error| Fatal::startup(format!("cannot watch for signals: {error}")))?;

    // Both, because `BlobStore::open` creates a staging directory inside whatever it is
    // given — so a `--blobs` pointed at the live store writes into it on the first request,
    // and the first version checked only `--data`. And before anything is created, so a
    // `--data-dir` aimed at the desktop's folder creates nothing inside it.
    refuse_live_data(&[&config.data, &config.blobs]).map_err(|e| Fatal::usage(format!("{e:#}")))?;
    if config.create_folders {
        for folder in [&config.data, &config.blobs] {
            std::fs::create_dir_all(folder).map_err(|error| {
                Fatal::startup(format!("cannot create {}: {error}", folder.display()))
            })?;
        }
    }
    if !config.data.is_dir() {
        return Err(Fatal::usage(format!("{} is not a directory", config.data.display())));
    }
    check_exposure(&config).map_err(|e| Fatal::usage(format!("{e:#}")))?;
    // Held until `run` returns, which is the end of the process: the operating system lets
    // go of it however the process ends, so a crash leaves nothing locked.
    let lock = lifecycle::lock_data(&config.data)?;

    let listener = TcpListener::bind(config.addr).map_err(|error| {
        let taken = matches!(
            error.kind(),
            std::io::ErrorKind::AddrInUse
                | std::io::ErrorKind::AddrNotAvailable
                | std::io::ErrorKind::PermissionDenied
        );
        let message = format!("cannot listen on {}: {error}", config.addr);
        if taken && config.addr.port() != 0 {
            Fatal { code: "port-unavailable", ..Fatal::startup(message) }
        } else {
            Fatal::startup(message)
        }
    })?;
    let actual = listener.local_addr().unwrap_or(config.addr);

    let purged = library_api::purged(&config.data);
    let boards = list_boards(&config.data)
        .unwrap_or_default()
        .into_iter()
        .filter(|index| library_api::stem_of(&index.path).is_none_or(|id| !purged.contains(id)))
        .count();
    say(format_args!(
        "velmd {} ({}) — serving {boards} board(s){}",
        env!("CARGO_PKG_VERSION"),
        &env!("VELM_GIT_SHA")[..7.min(env!("VELM_GIT_SHA").len())],
        if config.sidecar.is_some() { " as a sidecar" } else { "" },
    ));
    say(format_args!("  data    {}", config.data.display()));
    say(format_args!("  blobs   {}", config.blobs.display()));
    say(format_args!("  lock    {}", lock.path().display()));
    match &config.web {
        Some(dir) => say(format_args!("  client  {}", dir.display())),
        None => say("  client  (not served — pass --web web/dist)"),
    }
    say(format_args!(
        "  auth    {}",
        if config.token.is_some() { "bearer token required" } else { "none (loopback only)" }
    ));
    if !config.app_origins.is_empty() {
        say(format_args!("  origins {}", config.app_origins.join(", ")));
    }
    say(format_args!("  http://{actual}/"));
    say("");
    // ⚠ The second half of this used to read "and no route can change a board". That stopped
    // being true the moment `/sync` landed, and a banner that overstates what a program will
    // not do is worse than no banner: it is the `locked: false` trap printed to a terminal.
    say("This program removes a file in one case only: a board its owner deletes");
    say("permanently from Recently deleted, which goes as the desktop app deletes one.");
    say("Several other routes change what is on disk and none of them can destroy a board.");
    say("`POST /sync` only ever *merges* — a Loro update cannot remove what it did not");
    say("add, and a labelled restore point is taken before the first change any board");
    say("ever receives from the web. Import, create and duplicate only ever *create*, at a");
    say("name nothing was using, claimed exclusively so the kernel refuses rather than this");
    say("program having to remember. A board's name is changed inside the document; no file");
    say("is ever renamed.");
    say("It does open boards with SQLite, which writes a -wal sidecar: point --data at");
    say("a copy, never at the directory the desktop app is using.");

    let mut server = Server::new(config);
    server.shutdown = Arc::clone(&shutdown);
    server.bound = Some(actual);
    let server = Arc::new(server);
    let live = Arc::new(AtomicUsize::new(0));

    let stopped_early = shutdown.wake_at(actual);
    if let Some(sidecar) = &server.config.sidecar
        && sidecar.watch_stdin
    {
        lifecycle::watch_stdin(Arc::clone(&shutdown))
            .map_err(|error| Fatal::startup(format!("cannot watch stdin: {error}")))?;
    }
    if server.config.parent_pid.is_some() || server.sidecar() {
        lifecycle::watch_parent(server.config.parent_pid, Arc::clone(&shutdown))
            .map_err(|error| Fatal::startup(format!("cannot watch the parent process: {error}")))?;
    }
    if server.sidecar() {
        lifecycle::emit(&lifecycle::ready_line(actual.port()));
    }

    let incoming = if stopped_early { None } else { Some(listener.incoming()) };
    for stream in incoming.into_iter().flatten() {
        // Checked first, so the connection `Shutdown::request` opens to wake this loop is
        // dropped unanswered rather than served.
        if shutdown.requested() {
            break;
        }
        let Ok(stream) = stream else { continue };
        if live.load(Ordering::Relaxed) >= MAX_CONNECTIONS {
            // Refused rather than queued. A queue that grows without bound is the same
            // failure as no bound at all, just later and harder to see.
            //
            // ⚠ The write timeout is set **here**, not only in `serve_one`: this write happens
            // on the accept thread, so a client that never drains its receive window would
            // otherwise block the whole listener inside `write_all` with no timeout at all —
            // the refusal path becoming the outage it exists to prevent.
            let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(10)));
            let _ = respond(&stream, 503, "text/plain", b"velmd is busy\n", None);
            continue;
        }
        live.fetch_add(1, Ordering::Relaxed);
        let server = Arc::clone(&server);
        let live = Arc::clone(&live);
        std::thread::spawn(move || {
            serve_one(&server, stream);
            live.fetch_sub(1, Ordering::Relaxed);
        });
    }
    // Nothing new is accepted from here: the listener is closed, so a connection now is
    // refused by the operating system rather than left waiting for an answer.
    drop(listener);
    finish(&server, &live, &shutdown);
    drop(lock);
    Ok(())
}

/// The end of a stop: drain, take the locks, report.
///
/// ⚠ **What "flushes all boards" means here, precisely.** velmd keeps no board in memory
/// between requests: every request that changes a board opens it, commits one SQLite
/// transaction (`synchronous=FULL`) and closes it before it answers. So there is nothing to
/// write at the end. What a stop must not do is end the process *during* one of those
/// transactions — SQLite would roll it back on the next open, which is safe but loses an edit
/// the client was never told about. Waiting for the running requests, then holding the board
/// lock and the records lock while the process ends, closes that window.
fn finish(server: &Server, live: &AtomicUsize, shutdown: &Shutdown) {
    let began = Instant::now();
    let drained_by = began + DRAIN;
    while live.load(Ordering::SeqCst) > 0 && Instant::now() < drained_by {
        std::thread::sleep(Duration::from_millis(10));
    }
    let unfinished = live.load(Ordering::SeqCst);
    let held_by = Instant::now() + LOCK_GRACE;
    let boards = lifecycle::hold_until(&server.boards, held_by);
    let records = lifecycle::hold_until(&server.records, held_by);
    let accounts = lifecycle::hold_until(&server.accounts, held_by);
    if unfinished > 0 {
        elog!(
            "velmd: {unfinished} request(s) still running after {}s; stopping anyway",
            DRAIN.as_secs()
        );
    }
    if boards.is_none() || records.is_none() || accounts.is_none() {
        elog!(
            "velmd: a write was still running when the stop ran out of time; SQLite rolls an \
             unfinished transaction back on the next open, so no board is damaged, but that \
             request's change was not kept"
        );
    }
    say(format_args!(
        "velmd: stopped ({}) after {} ms",
        shutdown.reason(),
        began.elapsed().as_millis()
    ));
    if server.sidecar() {
        lifecycle::emit(&lifecycle::stopped_line(shutdown.reason()));
    }
    shutdown.finish();
    // The guards are dropped only now, as `run` returns and the process ends: nothing may
    // start a board write between the stopped line and the exit.
    std::mem::forget(boards);
    std::mem::forget(records);
    std::mem::forget(accounts);
}

/// Refuse to open the directory the desktop app is using.
///
/// The prose warning is in three places already and prose does not stop anybody at one in
/// the morning. This is the one mistake with an irreversible outcome — two SQLite writers
/// over one board — and it has exactly one well-known path, so it is worth checking for by
/// name rather than trusting the reader.
fn refuse_live_data(paths: &[&Path]) -> anyhow::Result<()> {
    for path in paths {
        // ⚠ **Matched on the shape of the path, not against `$HOME`.** The first version read
        // `HOME`, built the one well-known directory and compared — which meant no `HOME`, no
        // check. systemd sets none unless the unit says so and `sudo` clears it, so the guard
        // was disabled in exactly the deployment it was written for. It also degraded to
        // *allow* when either `canonicalize` failed, which is the wrong direction for a guard
        // whose failure costs a board.
        //
        // The desktop app's folder is `<data dir>/Vellum` on every platform
        // (`vellum-app`'s `data_directory`): `~/Library/Application Support/Vellum` on macOS,
        // `%APPDATA%\Vellum` — `…\AppData\Roaming\Vellum` — on Windows, and
        // `~/.local/share/Vellum` on Linux. Compared without case, because the file systems
        // the first two live on ignore it and a path typed by hand may not match it.
        let full = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        let text = full.to_string_lossy().to_lowercase().replace('\\', "/");
        let live = ["application support/vellum", "appdata/roaming/vellum", ".local/share/vellum"]
            .iter()
            .any(|shape| text.contains(shape));
        anyhow::ensure!(
            !live,
            "{} is inside the desktop app's own data directory.\n\
             velmd opens boards with SQLite and creates a staging directory in a blob store, \
             and two live writers over one board file is the one thing that corrupts one.\n\
             Copy it first:  rsync -av --checksum '{}/' /srv/velm/data/",
            full.display(),
            full.display()
        );
    }
    Ok(())
}

/// Whether this request reached us through a reverse proxy.
///
/// The three headers every proxy in common use sets — `X-Forwarded-For` and `X-Real-IP` by
/// convention, `Forwarded` by RFC 7239. Presence is the whole test: the *value* is attacker
/// -influenced and is never read, so there is nothing here to spoof into a bypass.
pub(crate) fn proxied(headers: &std::collections::BTreeMap<String, String>) -> bool {
    const FORWARDING: [&str; 3] = ["x-forwarded-for", "x-real-ip", "forwarded"];
    // `read_head` lower-cases every name as it parses, so these compare directly — but
    // `eq_ignore_ascii_case` anyway, because a guard that depends on an upstream detail is
    // one that a change upstream turns off silently, which is this file's own recent lesson.
    headers.keys().any(|name| FORWARDING.iter().any(|marker| name.eq_ignore_ascii_case(marker)))
}

/// A public address needs a token. Loopback does not.
///
/// The asymmetry is the point: local development should not need a secret, and the moment
/// this is reachable from anywhere else it is guarding boards that cannot be re-imported.
/// Checked before the socket is bound, so the failure arrives before anything is exposed.
fn check_exposure(config: &Config) -> anyhow::Result<()> {
    if config.token.is_some() {
        return Ok(());
    }
    let loopback = match config.addr.ip() {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback(),
    };
    anyhow::ensure!(
        loopback,
        "refusing to listen on {} with no token.\n\
         Set one and try again:  VELMD_TOKEN=$(openssl rand -hex 32) velmd serve ...\n\
         A bare 127.0.0.1 needs no token; anything else is reachable by someone else.",
        config.addr
    );
    Ok(())
}

fn serve_one(server: &Server, stream: TcpStream) {
    // ⚠ **Shorter than [`HEAD_DEADLINE`], and the ordering is the whole guard.**
    //
    // At fifteen seconds this was *longer* than the ten-second deadline, so the deadline
    // could never bind first: a connection sending **zero bytes** sat inside one blocking
    // `read` for the full fifteen. With [`MAX_CONNECTIONS`] at 16 and no per-address limit,
    // sixteen silent sockets reconnecting every fifteen seconds take every slot — before the
    // token is checked, at no cost, from anywhere.
    //
    // It has to be *shorter* rather than merely different, and the arithmetic is worth
    // writing down because getting it wrong is subtle: `read_head` can only test the deadline
    // between reads, so a timeout of `t` against a deadline of `d` closes a silent connection
    // after `t × ceil(d / t)`. At 8s against 10s that is **16 seconds** — worse than the
    // fifteen this replaced, from a change that looks like a tightening.
    //
    // Three seconds is far past any real client's pause between the packets of one request
    // head, and 3 × 4 = 12s is the true bound on silence.
    //
    // ⚠ **`SO_RCVTIMEO` is per-read and socket-wide, so it governs the body too** — and
    // three seconds is *not* enough there. TCP's initial retransmit timeout is one second and
    // doubles, so two consecutive losses of one segment produce a gap of three seconds or
    // more, and a cellular-to-Wi-Fi handover does the same; a legitimate multi-megabyte sync
    // would fail on a lossy link. The body's read is raised at its own site, after the token
    // has been checked — which is the right place for it, because by then the connection has
    // proved it is a client rather than a silence.
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(60)));

    let Some(Head { method, target, headers, leftover }) = read_head(&stream) else {
        let _ = respond(&stream, 400, "text/plain", b"bad request\n", None);
        return;
    };
    ORIGIN.with(|slot| {
        slot.set(matching_origin(&server.config.app_origins, headers.get("origin")));
    });
    CORS_CONFIGURED.with(|slot| slot.set(!server.config.app_origins.is_empty()));
    let origin = server.origin();

    // ⚠ **The DNS-rebinding guard, and it runs before anything else is answered.** A page on
    // any website can make its own name resolve to 127.0.0.1 and then fetch this port as
    // *its own origin* — no CORS, because to the browser it is the same site. The token
    // still stands in its way, but health and the bundle are ungated, and the token is the
    // only thing between that page and every board. A sidecar is only ever reached as
    // `127.0.0.1`, `localhost` or `[::1]` with its own port, so any other `Host` is refused.
    if server.sidecar() && !own_host(headers.get("host"), server.bound_port()) {
        let _ = respond(
            &stream,
            421,
            "text/plain",
            b"this server answers only to its own loopback address\n",
            origin,
        );
        return;
    }

    // ⚠ **A tokenless server must not answer a request that came through a proxy.**
    //
    // `check_exposure` inspects the *bind address* and lets loopback through with no token,
    // on the reasoning that local development should not need a secret. That reasoning is
    // right and the guard is incomplete, because the canonical way to serve this on the
    // internet is **exactly** a loopback bind: WebGPU needs a secure context, velmd
    // terminates no TLS, so the documented deployment is Caddy or nginx on 443 forwarding to
    // `127.0.0.1:8787`. Written the obvious way — no token, since it is "only listening on
    // localhost" — that publishes every board with no gate at all, and the startup check
    // says nothing because the address really is loopback.
    //
    // A forwarding header is the one signal that distinguishes the two. It is set by every
    // reverse proxy and it is *absent* from a genuine local request, so refusing here costs
    // nothing to the case the exemption exists for and closes the case it accidentally
    // blessed. A header can be forged — but only by someone already able to reach a loopback
    // socket, who has this person's machine and does not need to.
    if server.config.token.is_none() && proxied(&headers) {
        elog!(
            "velmd: refusing a forwarded request: this server has no VELMD_TOKEN set.\n\
             It is bound to a loopback address, which needs no token — but something is \
             forwarding requests to it from elsewhere, which means the boards behind it are \
             reachable with no gate at all.\n\
             Set one and restart:  VELMD_TOKEN=$(openssl rand -hex 32) velmd serve ..."
        );
        let _ = respond(
            &stream,
            403,
            "text/plain",
            b"this server is not configured to be reached from outside this machine\n",
            None,
        );
        return;
    }

    // A browser sends a preflight before a cross-origin request carrying an
    // `Authorization` header. Answered before the token is checked, deliberately: a
    // preflight never carries the token, so checking first would make every cross-origin
    // request fail at the door with a message nobody can see.
    //
    // `Access-Control-Max-Age` is sent with it, so a client making a request a second does
    // not double its round trips; ten minutes is the most Chromium honours anyway.
    //
    // A Chromium that applies Private Network Access to the page asks, in the preflight,
    // whether this loopback server agrees to be reached from it
    // (`Access-Control-Request-Private-Network: true`), and refuses the request unless the
    // answer says so. The agreement is given to a configured app origin only — the origin the
    // CORS headers already let read every answer — so it opens nothing they did not.
    if method == "OPTIONS" {
        let mut extra = Vec::new();
        if origin.is_some() {
            extra.push("Access-Control-Max-Age: 600".to_owned());
            let asks = headers.get("access-control-request-private-network");
            if asks.is_some_and(|value| value.trim().eq_ignore_ascii_case("true")) {
                extra.push("Access-Control-Allow-Private-Network: true".to_owned());
            }
        }
        let _ = respond_with(&stream, 204, "text/plain", b"", origin, &extra);
        return;
    }
    // `HEAD` is a `GET` with the body suppressed, which is what every uptime monitor and
    // `curl -I` sends first. Answering it 405 is the wrong answer to the most common probe,
    // on a server whose health route exists precisely so an operator can tell "not running"
    // from "wrong token".
    let head_only = method == "HEAD";
    HEAD_ONLY.with(|flag| flag.set(head_only));
    // ⚠ **`DELETE` joined this list with signing out, and forgetting it cost a sign-out that
    // silently did nothing.** This guard sits sixty lines above the `DELETE` arm that answers
    // `/api/v1/session`, so the arm was unreachable: measured, sign-out answered 405 and the
    // session stayed live — the browser dropped its cookie and the credential kept working.
    // The message names the methods too, because "this server only answers GET" was already
    // false the day `/sync` landed.
    if !matches!(method.as_str(), "GET" | "POST" | "DELETE") && !head_only {
        let _ = respond(
            &stream,
            405,
            "text/plain",
            b"this server answers GET, POST and DELETE\n",
            origin,
        );
        return;
    }

    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target.as_str(), ""),
    };

    // Health is deliberately outside the token, so a person setting this up can tell "the
    // server is not running" from "my token is wrong" without a second tool.
    if path == "/api/v1/health" {
        // ⚠ `sha` is the commit of the **running process**, stamped at build time by
        // `build.rs`. It is here so a deploy can verify what it actually restarted rather
        // than reporting `git rev-parse HEAD` — the checkout, which is not the same claim.
        //
        // `pid`, `mode` and `api` are for a host that owns the process: the pid it started,
        // whether it is talking to the sidecar it started rather than something else on that
        // port, and which routes exist (`lifecycle::API`).
        let body = format!(
            "{{\"velmd\":\"{}\",\"sha\":\"{}\",\"ok\":true,\"pid\":{},\"mode\":\"{}\",\
             \"api\":{}}}",
            env!("CARGO_PKG_VERSION"),
            env!("VELM_GIT_SHA"),
            std::process::id(),
            if server.sidecar() { "sidecar" } else { "server" },
            lifecycle::API,
        );
        let _ = respond(&stream, 200, "application/json", body.as_bytes(), origin);
        return;
    }

    // ⚠ **The token gates the boards, not the application.**
    //
    // `/api/v1/*` is this person's data and needs the gate. The static bundle is not: it is
    // the same MIT-licensed wasm anybody can build from the public repository, and gating it
    // does not work anyway — a `<script type="module">` and
    // `WebAssembly.instantiateStreaming` fetch their own URLs and cannot be handed a header
    // or a query string, so a bundle behind the gate cannot load itself. Measured: with the
    // gate over everything, the page answered 401 to its own module import and sat on
    // "Starting…" for ever, which reads as a broken build rather than a missing token.
    //
    // What an unauthenticated caller can therefore get is the app. What they cannot get is a
    // board, a board's name, a picture, or the fact that any board exists.
    // ⚠ **The carve-out that makes accounts reachable at all**, and it was written, tested and
    // left with no caller — the eleventh time in this repository that a hop between a gesture
    // and its effect had none. A browser arriving at the sign-in page has no token: it is
    // there to obtain the thing that would authorise it. Without this a server with a
    // `$VELMD_TOKEN` set answers 401 to its own sign-in route and no account can ever be used,
    // on a page that looks like it is simply refusing the right password.
    //
    // Exactly two routes, and `accounts::is_exempt_from_the_bearer_gate` names why each: the
    // session route, which cannot require what it hands out, and `whoami`, whose whole job is
    // to answer *"you are nobody"*. Every board, name and picture stays behind the gate.
    //
    // ⚠ **Two ways to be authorised, and the gate fires when *either* is configured.** A
    // tokenless server that has accounts on it would otherwise have accounts deciding nothing
    // — anybody could read every board and the sign-in page would be decoration. The
    // consequence is stated rather than discovered: a desktop syncing to a tokenless server
    // starts answering 401 the moment the first account is made, so `$VELMD_TOKEN` is what
    // that machine keeps using. `accounts::configured` fails **closed** on a poisoned lock,
    // because its `false` is the answer that opens the boards.
    //
    // ⚠ **Sidecar mode has one way in, and it is the token.** No account, no session cookie,
    // no carve-out: the only program that should ever reach a sidecar is the one that started
    // it and handed its own window the token, and every exemption below exists for a stranger
    // arriving at a public server — which a sidecar never has.
    let sidecar = server.sidecar();
    let gated = sidecar || server.config.token.is_some() || accounts::configured(server);
    let caller = match &server.config.token {
        Some(expected) if authorised(&headers, query, expected) => Some(accounts::Caller::Token),
        _ if sidecar => None,
        _ => accounts::identity(server, &headers).map(accounts::Caller::Account),
    };
    // ⚠ **The account-creation carve-out, and it is a condition rather than a path.** Making
    // an account is the write a server must accept from somebody who cannot yet
    // authenticate — a fresh server with `$VELMD_TOKEN` set otherwise answers 401 to its own
    // setup form, and the operator's only way in is `curl` with a header the page does not
    // send. That is exactly what happened once: both the flag and the gate were wrong, and
    // either alone was fatal. Anybody adding a route here should read that sentence twice.
    //
    // ⚠ **It used to be conditioned on `setup_is_open` and no longer is**, because founding
    // the owner is no longer the only creation a server has to take from a stranger.
    // Redeeming an invite code is the second, and **the code is the credential the request
    // presents** — which the gate cannot see, because the gate cannot read a body.
    //
    // Conditioning it on "an invite is outstanding" was the alternative and is worse: the
    // difference between a gate 401 and a handler 403 tells an anonymous prober whether
    // somebody has been invited here lately, and it makes the honest refusal sentence
    // unreachable for the person who typed a spent code.
    //
    // What this exposes is strictly less than `/api/v1/session`, which is *path*-exempt and
    // runs a full Argon2 verify for anybody who asks: a body parse, a lock, and a
    // constant-time scan. The Argon2 hash sits behind a valid code.
    //
    // **The whole authority still lives in `Accounts::create_account`, under the accounts
    // lock**, which is where the race between two setup requests is settled and where the
    // three ways to succeed are ordered. And it is `POST` alone, so the account *listing*
    // stays admin-only — which is also why this is not a line in
    // `accounts::is_exempt_from_the_bearer_gate`: that function is by path, and a path
    // exemption would take `GET /api/v1/accounts` out of the gate with it.
    let creating_an_account = method == "POST" && accounts::is_accounts(path);
    let exempt =
        !sidecar && (accounts::is_exempt_from_the_bearer_gate(path) || creating_an_account);
    // In sidecar mode the client's render report is gated too: it is the one unauthenticated
    // write to this process's output, and nothing but the host's own window has a reason to
    // send one.
    let behind_the_gate = needs_token(path) || (sidecar && path == "/velm-report");
    if behind_the_gate && !exempt && gated && caller.is_none() {
        let _ = respond(&stream, 401, "text/plain", b"sign in, or send a bearer token\n", origin);
        return;
    }

    // Accounts are off in sidecar mode. `whoami` answers exactly what a token caller with no
    // session is told on a server — signed out, and no setup to offer — so the client draws
    // no account interface; everything else about accounts is refused outright.
    if sidecar && is_account_route(path) {
        let _ = if accounts::is_whoami(path) && matches!(method.as_str(), "GET" | "HEAD") {
            let body = accounts::signed_out_body(false);
            respond(&stream, 401, "application/json", body.as_bytes(), origin)
        } else {
            respond(
                &stream,
                403,
                "text/plain",
                b"accounts are off: this velmd runs inside another app, and its token is the \
                  only way in\n",
                origin,
            )
        };
        return;
    }

    // The host's way to stop its sidecar without a signal, which Windows does not have.
    // Answered before the stop is asked for, so the caller hears yes before the listener
    // closes; the drain then waits for this connection like any other.
    if path == lifecycle::SHUTDOWN_PATH {
        let _ = if !sidecar {
            respond(&stream, 404, "text/plain", b"not found\n", origin)
        } else if method != "POST" {
            respond(&stream, 405, "text/plain", b"stopping is a POST\n", origin)
        } else {
            let answered =
                respond(&stream, 202, "application/json", b"{\"stopping\":true}", origin);
            server.shutdown.request("shutdown-route");
            answered
        };
        return;
    }

    // ⚠ **After the token check, before `route`.** The order is load-bearing: a 401 must cost
    // zero buffered bytes, so the body is read only once the token has passed. And the `Err`
    // arm is not optional — a POST does not go through `route`, which is where the log line
    // and the 500 live, so without it a poisoned lock is a silently dropped connection.
    // ⚠ **Signing out is a DELETE and is answered before the POST block**, because the two
    // would otherwise both want `/api/v1/session` and the first match would win by accident
    // rather than by decision. It is also the one state-changing route that carries no body.
    if method == "DELETE" {
        // ⚠ **Every `DELETE` is answered here, including the ones that match nothing.**
        // Before this block ended in a 405 a `DELETE` to any other path fell past the `POST`
        // block into `route()`, whose `_` arm ends at `static_file` — so a delete request was
        // answered with **an HTML page**, 200. Nothing had noticed because signing out was
        // the only `DELETE` there was.
        let answered = if accounts::is_session(path) {
            accounts::sign_out(server, &headers, &stream)
        } else if let Some(code) = accounts::revoke_target(path) {
            // Decoded, for the reason every board id is: a client may percent-encode a path
            // segment, and `fold_code` reads what a person typed rather than what a URL says.
            accounts::revoke_invite(server, &headers, &percent_decode(code), &stream)
        } else if let Some((id, username)) = accounts::unshare_target(path) {
            // Decoded, because a board id is a file stem and real ones have spaces in them.
            let id = percent_decode(id);
            if accounts::may_see(server, &id, caller.as_ref()) {
                accounts::unshare_board(server, &headers, &id, &percent_decode(username), &stream)
            } else {
                // 404 rather than 403, the same answer and the same sentence every read route
                // gives: a different answer here would tell a stranger the board exists.
                respond(&stream, 404, "text/plain", b"no such board\n", origin)
            }
        } else {
            respond(
                &stream,
                405,
                "text/plain",
                b"DELETE answers signing out, revoking an invite code, and unsharing a board\n",
                origin,
            )
        };
        if let Err(error) = answered {
            elog!("velmd: {}: {error:#}", printable(path));
            let _ = respond(&stream, 500, "text/plain", b"something went wrong\n", origin);
        }
        return;
    }

    if method == "POST" {
        // ⚠ **Eleven routes answer POST now, and the 405 below has to name all of them.** An
        // error string that mentions only sync is a false claim in the one place a person
        // reads when they are already confused about why nothing happened.
        //
        // The dispatch is an enum rather than ten `if`s with ten bodies, because everything
        // after it — the length cap, the timeout raise, the body read, the 500 — is the same
        // for all of them and was worth writing once. What differs is exactly two things: how
        // many bytes the route will accept, and which function gets them.
        //
        // ⚠ `Post::Blob` is the one exception and it is marked at its own arm: it reads its
        // own body, because a picture can be 24 MB and `sync::read_body` refuses anything over
        // 8 MiB whatever its caller allowed.
        enum Post<'a> {
            Sync(&'a str),
            Import,
            Create,
            /// Capitalised, and that is not a style preference: `tests/rule_zero.rs` greps
            /// this crate for a bare `rename(` and would fire on the lowercase spelling.
            Rename(&'a str),
            SignIn,
            CreateAccount,
            CreateInvite,
            /// The board id. Sharing is registered here rather than in `manage.rs` because
            /// the shared list is `accounts.rs`'s state; the path shape follows `Rename`.
            Share(&'a str),
            /// The hash the caller says its body holds. Checked, never trusted — and this is
            /// the one POST that reads its own body, so it is answered before `read_body`.
            Blob(&'a str),
            /// Which of these blobs is not here yet, so a second push sends no bytes it does
            /// not have to.
            Missing,
            /// The desktop's filing — which boards are starred, which folder each is in, and
            /// what is in Recently deleted. The same path `GET` reports it from.
            Filing,
            /// A labelled restore point of a board as it is now. See `history.rs`.
            History(&'a str),
            /// Deleting a board from Recently deleted for good: its file goes, as the
            /// desktop's Delete permanently takes it. See `library_api::purge`.
            Purge(&'a str),
            /// The same, for everything in Recently deleted at once.
            EmptyTrash,
            /// The desktop's preferences for the tab — "Fetch link previews" and the rest.
            /// See `prefs.rs`.
            Preferences,
            /// A board's start view, kept in the library beside the preferences. See `prefs.rs`.
            StartView(&'a str),
            /// A full copy of a board, history and restore points included.
            Duplicate(&'a str),
            /// A Miro backup (`.rtb`), streamed into the blob store. Like `Blob`, it reads its
            /// own body: one archive can be a hundred megabytes.
            Archive,
            /// A Miro clipboard payload turned into a board that is never saved, answered as
            /// its snapshot bytes for the tab to paste. See `paste::convert`.
            Convert,
            /// What a clipboard payload is, and the name of the board it came from when a
            /// held backup says. Read-only. See `paste::peek`.
            Peek,
        }
        // ⚠ Signing out is a **DELETE**, and it is answered before the POST block below,
        // because a session that could only be ended by a POST would be one a browser's own
        // navigation could be tricked into ending. `SameSite=Strict` is what actually stops
        // that; the method is the part a reader checks first.
        let post = if let Some(id) = sync::board_id(path) {
            Some(Post::Sync(id))
        } else if paste::is_import(path) {
            Some(Post::Import)
        } else if paste::is_convert(path) {
            Some(Post::Convert)
        } else if paste::is_peek(path) {
            Some(Post::Peek)
        } else if archives::is_archives(path) {
            Some(Post::Archive)
        } else if let Some(id) =
            history::target(path).and_then(|(id, point)| point.is_none().then_some(id))
        {
            Some(Post::History(id))
        } else if let Some(id) = library_api::purge_target(path) {
            Some(Post::Purge(id))
        } else if library_api::is_empty_trash(path) {
            Some(Post::EmptyTrash)
        } else if path == prefs::PATH {
            Some(Post::Preferences)
        } else if let Some(id) = prefs::start_view_target(path) {
            Some(Post::StartView(id))
        } else if let Some(id) = manage::duplicate_target(path) {
            Some(Post::Duplicate(id))
        } else if manage::is_create(path) {
            Some(Post::Create)
        } else if accounts::is_session(path) {
            Some(Post::SignIn)
        } else if accounts::is_accounts(path) {
            Some(Post::CreateAccount)
        } else if accounts::is_invites(path) {
            Some(Post::CreateInvite)
        } else if let Some(id) = accounts::share_target(path) {
            Some(Post::Share(id))
        // ⚠ **The probe is tested before the upload, and the order is load-bearing.**
        // `/api/v1/blobs/missing` also matches `upload_target`, so an inverted chain would
        // route the probe to the upload and answer *"that is not a blob hash"* — loud, and it
        // stores nothing, since `missing` is seven characters and can never parse as 64 hex.
        // `blobs.rs` asserts both halves so the order is documented rather than remembered.
        } else if library_api::is_filing(path) {
            Some(Post::Filing)
        } else if blobs::is_missing(path) {
            Some(Post::Missing)
        } else if let Some(hash) = blobs::upload_target(path) {
            Some(Post::Blob(hash))
        } else {
            manage::rename_target(path).map(Post::Rename)
        };
        let Some(post) = post else {
            let _ = respond(
                &stream,
                405,
                "text/plain",
                b"POST answers a board's sync route, the importer and its converter, making, \
                  naming, duplicating or deleting a board, a board's restore points, sharing \
                  one, signing in, making an account, minting an invite code, storing a picture \
                  or a Miro backup, asking which pictures are missing, storing the desktop's \
                  filing, emptying Recently deleted, changing a preference or a board's start \
                  view, and stopping a sidecar\n",
                origin,
            );
            return;
        };
        // ⚠ **A name is a kilobyte and a board is megabytes, so the cap is per route** — and
        // it is checked here, before a byte of body is read, rather than after. `manage` owns
        // its own parser for the sentences: sync's refusal says *"that sync request is too
        // large"*, and an operator who reads that after a failed **create** goes looking in
        // the wrong file.
        let length = match match post {
            // A username and a password are smaller than a board's name and much smaller
            // than a board; its own cap, so the refusal names the route the person was using.
            // A mint's body is `{}` and a share's is one username, so both fit far inside it.
            Post::SignIn | Post::CreateAccount | Post::CreateInvite | Post::Share(_) => {
                accounts::content_length(&headers)
            }
            Post::Create | Post::Rename(_) => manage::content_length(&headers),
            // Each of these carries `{}` or one short label; a JSON body still, so a plain
            // form on another page cannot forge one (the argument `library_api` makes).
            Post::History(_)
            | Post::Purge(_)
            | Post::EmptyTrash
            | Post::Preferences
            | Post::StartView(_)
            | Post::Duplicate(_) => library_api::small_json_length(&headers),
            Post::Archive => archives::upload_length(&headers),
            // ⚠ **The upload's is the only one that can answer 415**, and that is the
            // cross-site forgery defence rather than pedantry: `application/octet-stream` is
            // off the CORS safelist, so a plain form on a page the owner visits cannot forge
            // a request to the one route that writes to this disk for ever. `blobs.rs` gives
            // the argument, and why naming the hash does *not* make the check unnecessary.
            Post::Blob(_) => blobs::upload_length(&headers),
            Post::Missing => blobs::manifest_length(&headers),
            // ⚠ **Not `manage`'s kilobyte.** A filing names every board on the Mac, so the
            // cap that fits a board's *name* would refuse a library of six. Its own sentence,
            // for the reason the comment above this match gives.
            Post::Filing => library_api::content_length(&headers),
            Post::Sync(_) | Post::Import | Post::Convert | Post::Peek => {
                sync::content_length(&headers)
            }
        } {
            Ok(length) => length,
            Err(refusal) => {
                let _ = respond(
                    &stream,
                    refusal.status,
                    "text/plain",
                    refusal.message.as_bytes(),
                    origin,
                );
                return;
            }
        };
        // The head is in and the token has passed, so this is a real client rather than a
        // silence holding a slot. A body can be megabytes over a lossy link, where a three-
        // second gap between segments is two retransmits rather than a stall — see the
        // arithmetic on the head's timeout above.
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(30)));
        // ⚠ **The one POST that reads its own body, and it has to branch here** — after the
        // read timeout is raised, because it reads from the socket, and before `read_body`,
        // because it must not call it at all. `read_body` re-checks `sync::MAX_BODY`
        // internally whatever its caller allowed, so a 24 MB picture through it comes back as
        // *"that request body did not arrive"*: a truthful-sounding 400 about the wrong thing.
        // Three of the assets in the store this was written for are over that cap.
        //
        // `leftover` is what the head parser already pulled off the socket — up to the
        // `BufReader`'s 8 KiB — and it is in scope exactly here. The six lines below repeat
        // the shared 500 path deliberately: this arm returns before the body read that the
        // shared one runs after.
        if let Post::Blob(hash) = &post {
            let answered = blobs::upload(server, hash, &leftover, length, &stream);
            if let Err(error) = answered {
                elog!("velmd: {}: {error:#}", printable(path));
                let sentence = b"something went wrong\n";
                let _ = respond(&stream, 500, "text/plain", sentence, origin);
            }
            return;
        }
        // The other route that streams its own body, for the same reason: a Miro backup is
        // far past `sync::MAX_BODY`, and it goes to disk as it arrives rather than to memory.
        if let Post::Archive = &post {
            let answered = archives::upload(server, &leftover, length, &stream);
            if let Err(error) = answered {
                elog!("velmd: {}: {error:#}", printable(path));
                let sentence = b"something went wrong\n";
                let _ = respond(&stream, 500, "text/plain", sentence, origin);
            }
            return;
        }
        let Some(body) = sync::read_body(&stream, &leftover, length) else {
            let _ = respond(
                &stream,
                400,
                "text/plain",
                b"that request body did not arrive\n",
                origin,
            );
            return;
        };
        // One 500 path for all four. The `Err` arm is not optional and not shared with
        // anything: a POST never reaches `route`, which is where the log line and the 500
        // otherwise live.
        let answered = match post {
            // Decoded, because a board id is a file stem and real ones have spaces in them.
            // The same decode the snapshot route needs, and it was the sibling check that
            // found it: a board reachable for reading and not for syncing would be a board
            // that loads and then silently never updates.
            Post::Sync(id) => {
                // ⚠ **The one write route that had no ownership check, while every read route
                // did.** `Post::Rename` three lines below already asked; this did not, and it
                // is the worse omission of the two: `sync::handle` **merges into the board**,
                // non-undoably, so a signed-in account that could not so much as list somebody
                // else's board could still write into it by naming it directly.
                //
                // 404 rather than 403, and the same sentence the read routes use: a different
                // answer here would tell a stranger the board exists, which is most of what
                // they wanted to know.
                let id = percent_decode(id);
                if accounts::may_see(server, &id, caller.as_ref()) {
                    sync::handle(server, &id, &body, &stream)
                } else {
                    respond(&stream, 404, "text/plain", b"no such board\n", origin)
                }
            }
            Post::Import => paste::handle(server, query, &body, caller.as_ref(), &stream),
            Post::Create => manage::create(server, &body, caller.as_ref(), &stream),
            Post::Rename(id) => {
                // ⚠ Renaming is a write to a board, so it needs the same visibility check a
                // read does — and `may_see` answering false must give the same 404 the read
                // gives, or the *difference* between the two answers tells a stranger the
                // board exists.
                let id = percent_decode(id);
                if accounts::may_see(server, &id, caller.as_ref()) {
                    manage::rename_board(server, &id, &body, &stream)
                } else {
                    respond(&stream, 404, "text/plain", b"no such board\n", origin)
                }
            }
            Post::SignIn => accounts::sign_in(server, &headers, &body, &stream),
            Post::CreateAccount => accounts::create_account(server, &headers, &body, &stream),
            Post::CreateInvite => accounts::create_invite(server, &headers, &body, &stream),
            Post::Share(id) => {
                // ⚠ The same visibility check renaming and syncing make, and the same 404:
                // a stranger must not learn that a board exists by being told they may not
                // share it. Who may *share* it is a stricter rule and is decided inside
                // `share_board`, under the accounts lock, where the owner is known.
                let id = percent_decode(id);
                if accounts::may_see(server, &id, caller.as_ref()) {
                    accounts::share_board(server, &headers, &id, &body, &stream)
                } else {
                    respond(&stream, 404, "text/plain", b"no such board\n", origin)
                }
            }
            Post::Missing => blobs::missing(server, &body, &stream),
            // ⚠ Admin only, and the check is inside rather than here: `may_file` is stricter
            // than `may_see` — the filing is one file for the whole server, so a second
            // account writing it would replace the first account's answer rather than add to
            // it. 403 and not 404: nothing about a board's existence is disclosed by it.
            Post::Filing => library_api::receive(server, &headers, &body, caller.as_ref(), &stream),
            Post::History(id) => {
                // The visibility rule every board route uses, and the same 404.
                let id = percent_decode(id);
                if accounts::may_see(server, &id, caller.as_ref()) {
                    history::create(server, &id, &body, &stream)
                } else {
                    respond(&stream, 404, "text/plain", b"no such board\n", origin)
                }
            }
            Post::Purge(id) => {
                let id = percent_decode(id);
                if accounts::may_see(server, &id, caller.as_ref()) {
                    library_api::purge(server, &id, caller.as_ref(), &stream)
                } else {
                    respond(&stream, 404, "text/plain", b"no such board\n", origin)
                }
            }
            Post::EmptyTrash => library_api::empty_trash(server, caller.as_ref(), &stream),
            // Admin only, inside, for `Filing`'s reason: one file for the whole server.
            Post::Preferences => prefs::post(server, &headers, &body, caller.as_ref(), &stream),
            Post::StartView(id) => {
                // The visibility rule every board route uses, and the same 404.
                let id = percent_decode(id);
                if accounts::may_see(server, &id, caller.as_ref()) {
                    prefs::set_start_view(server, &id, &headers, &body, caller.as_ref(), &stream)
                } else {
                    respond(&stream, 404, "text/plain", b"no such board\n", origin)
                }
            }
            Post::Duplicate(id) => {
                let id = percent_decode(id);
                if accounts::may_see(server, &id, caller.as_ref()) {
                    manage::duplicate(server, &id, caller.as_ref(), &stream)
                } else {
                    respond(&stream, 404, "text/plain", b"no such board\n", origin)
                }
            }
            Post::Convert => paste::convert(server, &body, &stream),
            Post::Peek => paste::peek(server, &body, &stream),
            // Answered above, before `read_body` ran, because this is the one route whose
            // body can be larger than `sync::MAX_BODY`. The arm exists so that adding a
            // variant to `Post` is a compile error here rather than a silent fall-through.
            Post::Blob(_) => unreachable!("a blob upload is answered before the shared body read"),
            Post::Archive => unreachable!("an archive upload is answered before the body read"),
        };
        if let Err(error) = answered {
            elog!("velmd: {}: {error:#}", printable(path));
            let _ = respond(&stream, 500, "text/plain", b"something went wrong\n", origin);
        }
        return;
    }

    let result = route(server, path, query, &headers, caller.as_ref(), &stream);
    if let Err(error) = result {
        elog!("velmd: {}: {error:#}", printable(path));
        let _ = respond(&stream, 500, "text/plain", b"something went wrong\n", origin);
    }
}

/// Whether `host` is this sidecar's own loopback address and port.
///
/// Exactly the three spellings a local client produces from a URL — `127.0.0.1`, `localhost`
/// and `[::1]` — with the port the listener really has. No port, another port, or any other
/// name is refused: a page that rebinds its own domain to 127.0.0.1 sends its domain here.
fn own_host(host: Option<&String>, port: u16) -> bool {
    let Some(host) = host else { return false };
    let host = host.trim();
    ["127.0.0.1", "localhost", "[::1]"]
        .iter()
        .any(|name| host.eq_ignore_ascii_case(&format!("{name}:{port}")))
}

/// Every route that belongs to accounts, which sidecar mode turns off.
fn is_account_route(path: &str) -> bool {
    accounts::is_session(path)
        || accounts::is_accounts(path)
        || accounts::is_whoami(path)
        || accounts::is_invites(path)
        || accounts::revoke_target(path).is_some()
        || accounts::share_target(path).is_some()
        || accounts::unshare_target(path).is_some()
}

/// Whether a path is data rather than application.
///
/// One function so the rule is stated once and can be tested without a socket. Everything
/// under `/api/v1/` is this person's boards; everything else is the client, which is public
/// code and which cannot carry a token to its own module and wasm fetches anyway.
fn needs_token(path: &str) -> bool {
    path.starts_with("/api/v1/")
}

/// ⚠ `headers` is threaded in for the account routes alone: `whoami` and the account list
/// answer from the **session cookie**, which is a header, and neither has a body to carry it.
/// Every other arm ignores it.
fn route(
    server: &Server,
    path: &str,
    query: &str,
    headers: &std::collections::BTreeMap<String, String>,
    caller: Option<&crate::accounts::Caller>,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    match path {
        // The render proof. The wasm client posts here with what it measured, so a board can
        // be shown to have drawn on a device that cannot be screenshotted — a headless
        // browser, or an iPad in somebody's hands. It is a log line, not a store.
        "/velm-report" => {
            // ⚠ **Sanitised, and capped.** This is the only forensic record the server keeps,
            // and it is written from an unauthenticated request: `percent_decode` faithfully
            // turns `%0A` into a real newline and `%1b` into ESC, so without this an attacker
            // can forge lines indistinguishable from velmd's own, clear the operator's
            // terminal, retitle their window, or fill a redirected log a request at a time.
            say(format_args!("client: {}", printable(&percent_decode(query))));
            respond(stream, 204, "text/plain", b"", origin)
        }
        // The start screen's own route: the board list plus the two things the desktop shows
        // beside it — which boards are starred and which folder each is in. A second route
        // rather than four more keys on the one above, so a client written against the older
        // shape keeps working byte for byte. See `library_api`'s header.
        // Accounts. ⚠ **`whoami` alone sits outside the bearer gate here** — by
        // `accounts::is_exempt_from_the_bearer_gate`, together with the session route, which
        // is a POST and a DELETE and so is answered above. A person who has not signed in yet
        // has no token and no cookie, so a route that answers *"you are nobody"* from behind
        // the gate could never be reached and the server could never be set up at all.
        //
        // The other two are gated and admin-only, which is why they are not in that function:
        // it is by **path**, so putting one there would take its `POST` out of the gate too.
        accounts::PATH_WHOAMI => accounts::whoami(server, headers, stream),
        accounts::PATH_ACCOUNTS => accounts::list_accounts(server, headers, stream),
        // ⚠ Behind the gate, unlike the three above: listing invite codes needs an admin
        // session, and a code in this answer is a live credential.
        accounts::PATH_INVITES => accounts::list_invites(server, headers, stream),
        library_api::PATH => library_api::handle(server, caller, stream),
        prefs::PATH => prefs::get(server, stream),
        crate::search::PATH => crate::search::handle(server, query, caller, stream),
        archives::PATH => archives::list(server, stream),
        crate::links::PATH => crate::links::handle(server, query, stream),
        // The machine's faces for a tab's missing scripts (QA-4). Sidecar only, inside.
        crate::fonts::PATH => crate::fonts::list(server, query, stream),
        "/api/v1/boards" => {
            let body = {
                let _guard =
                    server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
                boards_json(&server.config.data, server, caller)
            };
            respond(stream, 200, "application/json", body.as_bytes(), origin)
        }
        _ => {
            if let Some(id) = path.strip_prefix("/api/v1/boards/").and_then(|r| r.strip_suffix("/snapshot")) {
                // ⚠ **Decoded, because a board id is a file stem and real ones have spaces
                // in them.** A browser sends `encodeURIComponent(id)`, so
                // *"BMW 2020 530i g30"* arrives as `BMW%202020%20530i%20g30` and matched
                // nothing: measured, a **404 on almost every board this user owns**, while a
                // board with a one-word name worked perfectly — which is what made it look
                // like a problem with particular boards rather than with every name.
                //
                // Decoding does not weaken the traversal defence, and that is worth stating
                // because it is the reason this is safe: `board_by_id` **compares** the id
                // against the stems of a directory listing rather than joining it onto a
                // path, so a decoded `../` is a stem that does not exist rather than a way
                // out of the directory.
                // ⚠ **The visibility check, and it belongs here rather than inside
                // `snapshot`.** A 404 rather than a 403: telling a stranger that a board
                // exists but is not theirs is telling them it exists. `board_by_id` already
                // answers 404 for a name nothing holds, so the two are indistinguishable from
                // outside, which is the point.
                let id = percent_decode(id);
                if !accounts::may_see(server, &id, caller) {
                    return respond(stream, 404, "text/plain", b"no such board\n", origin);
                }
                return snapshot(server, &id, stream);
            }
            if let Some(id) = crate::export::target(path) {
                // The same decode and the same visibility rule as the snapshot above: an
                // export is a read of the board, in another shape.
                let id = percent_decode(id);
                if !accounts::may_see(server, &id, caller) {
                    return respond(stream, 404, "text/plain", b"no such board\n", origin);
                }
                return crate::export::handle(server, &id, query, stream);
            }
            if let Some((id, point)) = history::target(path) {
                // The same decode and the same visibility rule as the snapshot above.
                let id = percent_decode(id);
                if !accounts::may_see(server, &id, caller) {
                    return respond(stream, 404, "text/plain", b"no such board\n", origin);
                }
                return match point {
                    None => history::list(server, &id, stream),
                    Some(point) => history::read(server, &id, point, stream),
                };
            }
            if let Some(hash) = path.strip_prefix("/api/v1/blobs/") {
                return blob(server, hash, stream);
            }
            if let Some(id) = crate::fonts::face_target(path) {
                return crate::fonts::face(server, id, stream);
            }
            if let Some(id) = prefs::start_view_target(path) {
                // The same decode and the same visibility rule as the snapshot above.
                let id = percent_decode(id);
                if !accounts::may_see(server, &id, caller) {
                    return respond(stream, 404, "text/plain", b"no such board\n", origin);
                }
                return prefs::start_view(server, &id, stream);
            }
            static_file(server, path, headers, stream)
        }
    }
}

/// The board list, as JSON, with no server paths in it.
///
/// ⚠ `BoardIndex::path` is an absolute path on the server and it is deliberately not sent.
/// A board is named to a client by its **file stem**, which is also what
/// [`board_by_id`] matches against — and matching rather than joining is what makes the id
/// incapable of traversing anywhere, since it never touches the filesystem at all.
fn boards_json(
    data: &Path,
    server: &Server,
    caller: Option<&crate::accounts::Caller>,
) -> String {
    let mut rows = Vec::new();
    let purged = library_api::purged(data);
    for index in list_boards(data).unwrap_or_default() {
        let Some(id) = index.path.file_stem().and_then(|s| s.to_str()) else { continue };
        if purged.contains(id) {
            continue;
        }
        // ⚠ Filtered here rather than at the card: a board this caller may not see must not
        // appear in the list at all. Its *name* and its item count are already information —
        // "a board called Payroll exists" is most of what somebody would want to know.
        if !accounts::may_see(server, id, caller) {
            continue;
        }
        // `modified` is milliseconds since the epoch, so the client formats it in the
        // reader's own locale rather than the server's. `0` for a clock the file predates,
        // which the picker renders as no date at all rather than as 1970.
        let modified = index
            .modified
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |since| since.as_millis());
        // ⚠ **Both keys are omitted rather than sent empty when the caller may not know.**
        // `accounts::sharing_of` answers `None` for anyone who is not the board's owner or an
        // admin, and `web/boards.js` distinguishes an absent `shared` ("this server does not
        // say") from an empty one ("nobody"). Sending `[]` to a caller who is simply not
        // entitled to the list would state the second while meaning the first, and the Share
        // panel would draw "Only you, so far." over a board that is shared with four people.
        let sharing = match accounts::sharing_of(server, id, caller) {
            Some((owner, shared)) => {
                let names: Vec<String> = shared.iter().map(|name| json_string(name)).collect();
                format!(",\"owner\":{},\"shared\":[{}]", json_string(&owner), names.join(","))
            }
            None => String::new(),
        };
        rows.push(format!(
            "{{\"id\":{},\"title\":{},\"items\":{},\"modified\":{modified}{sharing}}}",
            json_string(id),
            json_string(&index.title),
            index.item_count
        ));
    }
    format!("[{}]", rows.join(","))
}

/// Find a board by the id the list handed out.
///
/// By scan and compare, never by joining the id onto a directory. A joined path needs a
/// traversal check that has to be right; a comparison against stems that came out of a
/// directory listing cannot reach anything that is not already in that directory.
///
/// ⚠ **A board deleted for good is not found**, here and therefore everywhere: every route that
/// reaches a board by id comes through this function, so `library_api::purged` hides it from
/// snapshot, sync, rename, history, sharing and duplicate at once. Its file is still on disk.
pub(crate) fn board_by_id(data: &Path, id: &str) -> Option<PathBuf> {
    if library_api::purged(data).contains(id) {
        return None;
    }
    list_boards(data)
        .ok()?
        .into_iter()
        .map(|index| index.path)
        .find(|path| path.file_stem().and_then(|s| s.to_str()) == Some(id))
}

fn snapshot(server: &Server, id: &str, stream: &TcpStream) -> anyhow::Result<()> {
    let origin = server.origin();
    // ⚠ The lock is scoped to the *database* work and dropped before the write. It exists so
    // only one board is open at a time, which is a correctness argument about SQLite; holding
    // it across `respond` turns it into a throughput lock and hands any one slow reader the
    // ability to stall every board request for the length of the write timeout.
    let bytes = {
        let _guard = server.boards.lock().map_err(|_| anyhow::anyhow!("board lock poisoned"))?;
        let Some(path) = board_by_id(&server.config.data, id) else {
            return respond(stream, 404, "text/plain", b"no such board\n", origin);
        };
        let mut db = BoardDb::open_existing(&path)?;
        let Some(board) = db.load()? else {
            return respond(stream, 404, "text/plain", b"that board holds no snapshot\n", origin);
        };
        board.to_bytes()?
    };
    respond(stream, 200, "application/octet-stream", &bytes, origin)
}

fn blob(server: &Server, hash: &str, stream: &TcpStream) -> anyhow::Result<()> {
    let origin = server.origin();
    // Parsing is the traversal defence and it is total: a `Hash` is 32 bytes decoded from
    // exactly 64 hex characters, so there is no spelling of `..` or `/` that survives it.
    let Ok(hash) = hash.parse::<Hash>() else {
        return respond(stream, 400, "text/plain", b"that is not a blob hash\n", origin);
    };
    let store = BlobStore::open(&server.config.blobs)?;
    let Some(bytes) = store.get(&hash)? else {
        return respond(stream, 404, "text/plain", b"no such blob\n", origin);
    };
    respond(stream, 200, sniff(&bytes), &bytes, origin)
}

fn static_file(
    server: &Server,
    path: &str,
    headers: &std::collections::BTreeMap<String, String>,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    let Some(root) = &server.config.web else {
        return respond(stream, 404, "text/plain", b"not found\n", origin);
    };
    // ⚠ **`/` is the board picker, not the viewer.** It used to be `index.html`, which opens
    // *one* board and falls back to its own inline placeholder list when no `?board=` is
    // given — the list `chrome.js` itself calls *"wrong now that there is one"*. So the
    // ~1,200 lines of `boards.html` shipped as "the front door that did not exist" were
    // reachable only by pressing Back **inside a board you had already opened**, and the
    // address the hosting guide tells people to open landed on the placeholder.
    //
    // A front door nobody is routed to is not a front door. `index.html` is still served at
    // its own name, which is what every board link the picker builds points at.
    let relative = static_target(path);
    let Some(file) = under(root, relative) else {
        return respond(stream, 404, "text/plain", b"not found\n", origin);
    };
    let Ok(bytes) = std::fs::read(&file) else {
        return respond(stream, 404, "text/plain", b"not found\n", origin);
    };

    // ⚠ **Every file in this bundle is served under a name that never changes**, so a cache
    // allowed to *reuse* one without asking will hand out last week's `chrome.js` beside this
    // morning's wasm. Measured on velmapp.org: with no `Cache-Control` at all, Cloudflare fell
    // back to caching by file extension — `.js` for four hours, `.html` and `.wasm` not at all
    // — and injected `max-age=14400` into the browser too. A deploy therefore produced a
    // client assembled from two different commits for four hours, which looked exactly like a
    // deploy that had not happened. `no-cache` does not mean "do not store": it means "store
    // it, but revalidate before every use", which is the correct rule for an unhashed name.
    //
    // The ETag is what makes that cheap rather than ruinous. Without a validator the 6.5 MB
    // wasm was refetched in full on every single page load, because a cache with nothing to
    // ask about has no choice but to ask for all of it.
    let etag = etag_for(&bytes);
    let extra = bundle_cache_headers(&etag);
    if holds_already(headers.get("if-none-match"), &etag) {
        return respond_with(stream, 304, content_type(&file), b"", origin, &extra);
    }
    respond_with(stream, 200, content_type(&file), &bytes, origin, &extra)
}

/// A file's validator: the first 64 bits of its BLAKE3, quoted as an entity tag.
///
/// Content-derived rather than mtime-derived on purpose. `git pull` rewrites the mtime of
/// every file it touches whether or not the bytes moved, and `build-web.sh` copies the whole
/// page set on every run, so a timestamp would announce a change on each deploy and throw the
/// 6.5 MB wasm away for nothing. Strong, not weak: these bytes are the representation.
fn etag_for(bytes: &[u8]) -> String {
    format!("\"{}\"", &blake3::hash(bytes).to_hex()[..16])
}

/// The cache rule for the browser bundle, in one place so it is stated once.
fn bundle_cache_headers(etag: &str) -> [String; 2] {
    ["Cache-Control: no-cache".to_owned(), format!("ETag: {etag}")]
}

/// Whether an `If-None-Match` already holds this exact representation.
///
/// A list, per RFC 9110 §13.1.2, and a `W/` prefix is trimmed rather than compared: a client
/// that offers two candidates must not be told "changed" about the one it is holding.
fn holds_already(if_none_match: Option<&String>, etag: &str) -> bool {
    if_none_match.is_some_and(|sent| {
        sent.split(',').any(|candidate| candidate.trim().trim_start_matches("W/") == etag)
    })
}

/// Resolve a request path inside `root`, or refuse.
///
/// Component-wise, before touching the disk: any `..`, any absolute prefix and any Windows
/// prefix is a refusal rather than something to normalise away. `vellum-agent`'s
/// `filetree::resolve` settled on the same shape for the same reason — normalising first and
/// checking afterwards is how `a/../../etc` gets through.
fn under(root: &Path, relative: &str) -> Option<PathBuf> {
    let candidate = Path::new(relative);
    for part in candidate.components() {
        match part {
            Component::Normal(_) => {}
            _ => return None,
        }
    }
    let joined = root.join(candidate);
    // Then canonicalise and check anyway, because a symlink inside the directory is a way
    // out that no amount of component checking can see.
    let (real_root, real) = (root.canonicalize().ok()?, joined.canonicalize().ok()?);
    real.starts_with(&real_root).then_some(real)
}

/// Compare a token without leaking its length or its prefix through timing.
///
/// A naive `==` on a `String` returns at the first differing byte, which is enough to
/// recover a secret one character at a time over a network. The length is folded in as a
/// difference rather than as an early return for the same reason.
pub(crate) fn same_secret(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    // ⚠ The length is compared **first and honestly**. This used to fold it in as
    // `(a.len() ^ b.len()) as u8`, and the cast discarded every bit above the low byte — so
    // the real token followed by 256 NUL bytes compared equal, and `%00` in a query string
    // delivers them. The token's *length* is not the secret; its bytes are, and those are
    // still compared without an early return.
    if a.len() != b.len() {
        return false;
    }
    let mut difference = 0u8;
    for i in 0..a.len() {
        difference |= a[i] ^ b[i];
    }
    difference == 0
}

/// The token, from the header or from the query string.
///
/// The query string is there for one specific reason: `<script type="module">` and
/// `WebAssembly.instantiateStreaming` fetch their own URLs and cannot be given a header, so
/// a bundle behind a header-only gate cannot load itself. It is the weaker of the two — a
/// URL lands in browser history and in server logs — which is why the header is checked
/// first and why the instructions tell the reader to reach the client over its own origin.
fn authorised(headers: &BTreeMap<String, String>, query: &str, expected: &str) -> bool {
    if let Some(value) = headers.get("authorization")
        && let Some(token) = value.strip_prefix("Bearer ")
        && same_secret(token.trim(), expected)
    {
        return true;
    }
    for pair in query.split('&') {
        if let Some(token) = pair.strip_prefix("token=")
            && same_secret(&percent_decode(token), expected)
        {
            return true;
        }
    }
    false
}

/// A parsed request head, and whatever the reader took past it.
struct Head {
    method: String,
    target: String,
    headers: BTreeMap<String, String>,
    /// ⚠ See [`read_head`]: the body usually arrives inside the head parser's buffer.
    leftover: Vec<u8>,
}

/// The request head, and **whatever the reader took past it**.
///
/// ⚠ The fourth element is not tidiness. `BufReader` fills its 8 KB buffer from the socket
/// however few bytes the read asked for, so by the time the loop below sees `\r\n\r\n` the
/// first kilobytes of any body are already inside it — and a sync POST is small enough that
/// head and body arrive in one segment, which on loopback is every request. Dropping the
/// reader there loses them, and the body read then waits for bytes that were already
/// delivered until the timeout fires and the client gets a 400. Not an edge case: the
/// default path.
fn read_head(stream: &TcpStream) -> Option<Head> {
    let mut reader = BufReader::new(stream);
    let mut buffer = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    let began = std::time::Instant::now();
    loop {
        if buffer.len() >= MAX_HEAD || began.elapsed() > HEAD_DEADLINE {
            return None;
        }
        match reader.read(&mut byte) {
            Ok(1) => buffer.push(byte[0]),
            _ => return None,
        }
        if buffer.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let mut raw = [httparse::EMPTY_HEADER; 64];
    let mut request = httparse::Request::new(&mut raw);
    request.parse(&buffer).ok()?;
    let method = request.method?.to_owned();
    let target = request.path?.to_owned();
    let mut headers = BTreeMap::new();
    for header in request.headers.iter() {
        // ⚠ **The name is kept even when the value will not decode**, and that is a guard
        // rather than tidiness. `proxied()` tests for the *presence* of a forwarding header
        // and its doc says the value "is never read, so there is nothing here to spoof" — but
        // dropping the whole entry here meant the value *was* read, by this `from_utf8`, and
        // that read decided presence. A tokenless server behind the documented proxy, sent
        // `X-Forwarded-For: \xC3\x28`, saw no forwarding header and served every board.
        //
        // An undecodable value becomes empty rather than absent: nothing in this crate reads
        // a header value except `authorization`, where an empty string fails the compare, and
        // `content-length`, where it fails to parse. Both are the safe direction.
        let value = std::str::from_utf8(header.value).unwrap_or_default();
        headers.insert(header.name.to_ascii_lowercase(), value.to_owned());
    }
    Some(Head { method, target, headers, leftover: reader.buffer().to_vec() })
}

thread_local! {
    /// Whether this server has any app origin configured, for `Vary: Origin`. Set per
    /// connection beside [`ORIGIN`].
    static CORS_CONFIGURED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };

    /// Whether the request being answered on this thread was a `HEAD`.
    ///
    /// A thread-local rather than a parameter on `respond`, because every one of the dozen
    /// call sites would otherwise have to thread it through and any one that forgot would
    /// send a body to a client that asked for none. One connection is one thread here, so
    /// the scope is exactly right.
    static HEAD_ONLY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// [`respond`], plus response headers of the caller's own.
///
/// ⚠ **One writer, not two.** `Set-Cookie` is the only thing that needs this, and a second
/// response function for it would be a second copy of the status table, the CORS headers and
/// the framing — three things that would then drift apart silently. `respond` delegates here
/// with an empty slice, so every response in this program goes down one path.
///
/// Each entry is a whole header line without its terminator: `"Set-Cookie: velm_session=…"`.
pub(crate) fn respond_with(
    stream: &TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    origin: Option<&str>,
    extra: &[String],
) -> anyhow::Result<()> {
    respond_inner(stream, status, content_type, body, origin, extra)
}

pub(crate) fn respond(
    stream: &TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    origin: Option<&str>,
) -> anyhow::Result<()> {
    respond_inner(stream, status, content_type, body, origin, &[])
}

fn respond_inner(
    mut stream: &TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    origin: Option<&str>,
    extra: &[String],
) -> anyhow::Result<()> {
    let reason = match status {
        200 => "OK",
        // A stop that has been asked for and has not happened yet: `POST /api/v1/shutdown`.
        202 => "Accepted",
        204 => "No Content",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        // ⚠ **403 and 409 were missing for two releases, and they were reachable the whole
        // time.** `accounts::FORBIDDEN` is answered for every "you are not an admin" and
        // `accounts::CONFLICT` for every taken username, so *"that username is taken"* went
        // out labelled `HTTP/1.1 409 Internal Server Error` — a status line that contradicts
        // itself, from a server telling a client what to fix. `accounts.rs` predicted this in
        // the const's own doc and said the table would gain three arms; only two of them
        // landed, and nothing was watching the other one.
        //
        // The lesson is the table, not the number: an unlisted status falls through to the
        // `_` arm below and lies about itself. **Add the arm in the same edit that first
        // sends the status.**
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Content Too Large",
        415 => "Unsupported Media Type",
        // A sidecar reached by a name that is not its own loopback address — the
        // DNS-rebinding guard in `serve_one`.
        421 => "Misdirected Request",
        429 => "Too Many Requests",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    };
    // A 204 carries neither, per RFC 9110 §6.4.1 — and the one 204 that matters is the CORS
    // preflight, which has to survive an intermediary untouched or the cross-origin path
    // stops working entirely.
    //
    // A 304 is the same shape for a different reason (RFC 9110 §15.4.5): it has no body, and
    // a `Content-Length: 0` on one is a claim about a representation that was *not* sent —
    // which some caches read as "the resource is now empty". The validator headers the caller
    // passes in `extra` still go out below, which is the whole point of the response.
    let mut head = if status == 204 || status == 304 {
        format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\n")
    } else {
        format!(
            "HTTP/1.1 {status} {reason}\r\n\
             Content-Type: {content_type}\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\
             X-Content-Type-Options: nosniff\r\n",
            body.len()
        )
    };
    if let Some(origin) = origin {
        // Named explicitly, never `*`: a wildcard and `Authorization` together mean any page
        // on the internet can read this person's boards from their browser.
        //
        // `if-match` is allowed because the library's write is conditional on it, and `etag`
        // and `x-velm-import` are exposed because a script on another origin cannot read a
        // response header unless it is named here — the library's revision and the
        // converter's summary travel in them.
        // ⚠ `DELETE` belongs in the method list and was left out of it — it was already
        // wrong for signing out, before revoking a code and unsharing a board joined. This is
        // cosmetic on the deployment that ships, because cookie authentication cannot cross
        // an origin under `SameSite=Strict` and the cross-origin path is bearer-token only;
        // it is still a header that says something untrue about what this server answers.
        head.push_str(&format!(
            "Access-Control-Allow-Origin: {origin}\r\n\
             Access-Control-Allow-Headers: authorization, content-type, if-match\r\n\
             Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n\
             Access-Control-Expose-Headers: etag, x-velm-import\r\n\
             Vary: Origin\r\n"
        ));
    } else if CORS_CONFIGURED.with(std::cell::Cell::get) {
        // ⚠ **`Vary: Origin` on the answers that carry no CORS header too**, whenever any
        // origin is configured. A browser that caches this answer to a request with no
        // `Origin` — an `<img>` of a blob, say — must not hand it to a `fetch` from the app
        // origin, which needs the header this one lacks.
        head.push_str("Vary: Origin\r\n");
    }
    // ⚠ After the CORS block and before the blank line, so a caller's header cannot displace
    // one of ours and cannot land in the body. Each entry is a whole line without its
    // terminator; `Set-Cookie` is the only thing that uses this today.
    for line in extra {
        head.push_str(line);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    if !HEAD_ONLY.with(std::cell::Cell::get) {
        stream.write_all(body)?;
    }
    stream.flush()?;
    Ok(())
}

/// ⚠ `.wasm` must be `application/wasm` or `WebAssembly.instantiateStreaming` refuses the
/// module — with an error about the MIME type that reads nothing like "your server is
/// misconfigured", which is how an afternoon goes missing.
fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "text/javascript; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("json") => "application/json",
        Some("css") => "text/css; charset=utf-8",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        // `tokens.css` loads Inter from `fonts/*.woff2`, and with `nosniff` set an
        // octet-stream font is a console warning at best.
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

/// A blob's type from its first bytes.
///
/// Blobs are content-addressed, so their names are hashes and carry no extension at all.
/// The client hands what it fetches to `createImageBitmap`, which sniffs the bytes itself —
/// but `X-Content-Type-Options: nosniff` is set above, and a browser that is told
/// `application/octet-stream` and forbidden to sniff will refuse an image. So the type has
/// to be right here.
fn sniff(bytes: &[u8]) -> &'static str {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => "image/png",
        [0xFF, 0xD8, 0xFF, ..] => "image/jpeg",
        [b'G', b'I', b'F', b'8', ..] => "image/gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
        [0x00, 0x00, 0x01, 0x00, ..] => "image/x-icon",
        [b'%', b'P', b'D', b'F', ..] => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// One line, with no control characters in it, bounded.
///
/// **Control characters are the danger, not non-ASCII.** A newline forges a log line, ESC
/// drives the operator's terminal, and this is written from an unauthenticated request — but
/// the client's own reports are full of `·` and `×`, and mangling those to make the filter
/// simpler would cost the diagnostic to buy nothing. So the rule is exactly the hazard:
/// anything `char::is_control` becomes a `.`, and the whole line is capped.
pub(crate) fn printable(raw: &str) -> String {
    const MAX: usize = 1000;
    let mut out: String =
        raw.chars().take(MAX).map(|c| if is_unprintable(c) { '.' } else { c }).collect();
    if raw.chars().nth(MAX).is_some() {
        out.push('…');
    }
    out
}

/// Which file a request path names.
///
/// ⚠ **`/` is the board picker, not the viewer.** It used to be `index.html`, which opens
/// *one* board and falls back to its own inline placeholder list when no `?board=` is given —
/// the list `chrome.js` itself calls *"wrong now that there is one"*. So the page shipped as
/// "the front door that did not exist" was reachable only by pressing Back **inside a board
/// you had already opened**, and the address the hosting guide tells people to open landed on
/// the placeholder. A front door nobody is routed to is not a front door.
///
/// `index.html` is still served at its own name, which is what every board link the picker
/// builds points at.
fn static_target(path: &str) -> &str {
    match path {
        // ⚠ **The front door is the home page, and it has moved twice.** It served
        // `index.html` — which opens *one* board and falls back to a placeholder list its own
        // code calls obsolete — then `boards.html`, and now the page that says what Velm is.
        // Each move was right at the time and each left prose behind claiming the last one, so
        // the rule is worth stating: `/` is where a stranger arrives, and a stranger has not
        // signed in and does not know what this is.
        "/" => "home.html",
        // A named route, so the sign-in page can be linked to and bookmarked without the
        // `.html` — it is the one address a person might type.
        "/signin" | "/signin/" => "signin.html",
        // Kept, because every link this application has ever emitted points at it and a board
        // list that 404s is worse than one reachable by two names.
        "/boards" | "/boards/" => "boards.html",
        _ => path.trim_start_matches('/'),
    }
}

/// Whether a character must not reach a terminal.
///
/// ⚠ **`char::is_control` is not enough, and the gap is not academic.** Rust defines it as
/// Unicode category **Cc only** — `\0..=\x1f` and `\x7f..=\x9f`. It says nothing about
/// category **Cf**, which carries U+202E RIGHT-TO-LEFT OVERRIDE and the U+2066..=U+2069
/// isolates: a log line containing one renders *reversed* from that point on, so a forged
/// suffix can be made to read as though it came first. U+200B ZERO WIDTH SPACE hides a
/// segment outright. None of them is a control character by Rust's definition and every one
/// of them defeats what this function exists to guarantee.
///
/// Category is not directly available without a Unicode table, so the ranges are named. They
/// are the ones that alter the *order or visibility* of what follows. A joiner does neither —
/// U+200C and U+200D are orthography, and a soft hyphen is inert — so those are left alone
/// rather than replaced with a dot nobody can account for.
fn is_unprintable(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            // Bidi overrides and embeddings, and the isolates that replaced them.
            // ⚠ **Not the whole `200b..200f` block.** U+200C ZWNJ and U+200D ZWJ are inside
            // it and are *orthography*: every ZWJ emoji sequence in a board name would log
            // as its pieces — `👩‍💻` as two characters and a dot — and Persian and
            // Devanagari break at every ZWNJ. The doc above this promised they were left
            // alone and the range said otherwise.
            '\u{200b}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}'
            // Line and paragraph separators. Category Zl/Zp rather than Cc, so `is_control`
            // misses them — and a log consumer that splits on them sees two lines, which is
            // exactly the promise this function exists to keep.
            | '\u{2028}' | '\u{2029}'
            // The Arabic letter mark, and the deprecated tag block, which some renderers
            // still fold into the text before it.
            | '\u{061c}' | '\u{e0000}'..='\u{e007f}'
            // The byte-order mark, which some terminals treat as a directional hint.
            | '\u{feff}'
            // Interlinear annotation, which hides what follows it.
            | '\u{fff9}'..='\u{fffb}'
        )
}

pub(crate) fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(byte) => {
                        out.push(byte);
                        i += 3;
                    }
                    Err(_) => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            // ⚠ **`+` is a literal plus.** It means a space only in
            // `application/x-www-form-urlencoded`, which is a *body* encoding — applying it
            // to a path segment means a board named `C++ notes` decodes to `C  notes` and
            // answers 404. The picker's own links are safe either way because
            // `encodeURIComponent` emits `%2B`, so this only ever bit a hand-typed or copied
            // URL: the exact case somebody hits once and cannot explain.
            //
            // The query string is decoded by this same function, and a token is hex, so
            // nothing there wants the form rule either.
            other => {
                out.push(other);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A JSON string, escaped.
///
/// Hand-rolled because a board's title comes off a board file and goes into a response: a
/// title containing a quote would otherwise produce JSON the client cannot parse, and a
/// title is user content, so "that will not happen" is not a position worth taking.
pub(crate) fn json_string(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('"');
    for c in raw.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_path_cannot_leave_the_web_directory() {
        let root = std::env::temp_dir();
        for escape in ["../etc/passwd", "a/../../etc/passwd", "/etc/passwd", "..", "a/.."] {
            assert!(under(&root, escape).is_none(), "{escape} was allowed out of the root");
        }
    }

    /// The half that would make the test above vacuous: a real file must still resolve.
    #[test]
    fn an_ordinary_file_inside_the_directory_resolves() {
        let dir = std::env::temp_dir().join(format!("velmd-under-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), b"hi").unwrap();
        assert!(under(&dir, "index.html").is_some(), "a file in the root was refused");
    }

    #[test]
    fn a_token_compare_does_not_return_early() {
        assert!(same_secret("hunter2", "hunter2"));
        assert!(!same_secret("hunter2", "hunter3"));
        assert!(!same_secret("hunter2", "hunter22"));
        assert!(!same_secret("", "x"));
        assert!(same_secret("", ""));
    }

    /// A bearer token in a header is accepted; the same token misspelt is not; and the
    /// query-string form works, because a `<script type="module">` cannot send a header.
    #[test]
    fn a_request_is_authorised_by_header_or_by_query() {
        let mut headers = BTreeMap::new();
        headers.insert("authorization".to_owned(), "Bearer s3cret".to_owned());
        assert!(authorised(&headers, "", "s3cret"));
        assert!(!authorised(&headers, "", "other"));
        assert!(authorised(&BTreeMap::new(), "token=s3cret&x=1", "s3cret"));
        assert!(authorised(&BTreeMap::new(), "x=1&token=s3cret", "s3cret"));
        assert!(!authorised(&BTreeMap::new(), "token=nope", "s3cret"));
    }

    /// ⚠ A public address with no token must be refused *before* the socket is bound.
    ///
    /// A check that ran after binding would leave a window, however short, in which the
    /// boards are on the internet with no gate at all.
    #[test]
    fn a_public_address_needs_a_token() {
        let config = |ip: &str, token: Option<&str>| Config {
            data: PathBuf::from("/tmp"),
            blobs: PathBuf::from("/tmp"),
            web: None,
            addr: format!("{ip}:8787").parse().unwrap(),
            token: token.map(str::to_owned),
            app_origins: Vec::new(),
            behind_https: false,
            create_folders: false,
            sidecar: None,
            parent_pid: None,
        };
        assert!(check_exposure(&config("127.0.0.1", None)).is_ok(), "loopback needs no token");
        assert!(check_exposure(&config("0.0.0.0", None)).is_err(), "a public bind was allowed");
        assert!(check_exposure(&config("0.0.0.0", Some("s"))).is_ok());
    }

    /// ⚠ The gate covers the boards and not the bundle, and both halves are the assertion.
    ///
    /// Gating the bundle looks safer and is simply broken: a page's own module and wasm
    /// fetches cannot carry a token, so the client 401s on itself and never starts. Gating
    /// nothing puts irreplaceable boards behind a guessable URL.
    /// ⚠ A board id is a **file stem**, and real ones have spaces: this user's boards are
    /// named things like *"BMW 2020 530i g30"*. A browser sends `encodeURIComponent`, so
    /// without a decode almost every board on the server answered 404 while a one-word name
    /// worked — which reads as a problem with particular boards rather than with every name.
    ///
    /// Measured before the fix: `GET /api/v1/boards/BMW%202020%20530i%20g30/snapshot` gave
    /// **404**, and the same board under a one-word stem gave **200, 931,984 bytes**.
    #[test]
    fn a_board_id_with_spaces_survives_the_trip_through_a_url() {
        assert_eq!(percent_decode("BMW%202020%20530i%20g30"), "BMW 2020 530i g30");
        // The three other shapes a real stem reaches this function in.
        assert_eq!(percent_decode("Cars%20%26%20Bikes"), "Cars & Bikes");
        assert_eq!(percent_decode("caf%C3%A9"), "café");
        assert_eq!(percent_decode("plain-name"), "plain-name");
        // ⚠ A literal plus, not a space: that rule belongs to form bodies, and applying it
        // here made a board called `C++ notes` unreachable by a hand-typed URL.
        assert_eq!(percent_decode("C++ notes"), "C++ notes");
        assert_eq!(percent_decode("C%2B%2B%20notes"), "C++ notes");
    }

    /// Decoding must not become a way out of the data directory.
    ///
    /// It cannot be, and the reason is structural rather than careful: `board_by_id`
    /// **compares** an id against the stems of a directory listing instead of joining it onto
    /// a path, so a decoded `../` is simply a stem no board has. The assertion here is that
    /// the decode is honest about what it produced — a guard that silently mangled the input
    /// would be a guard nobody could reason about.
    #[test]
    fn a_traversal_in_an_id_decodes_to_something_no_board_is_called() {
        let decoded = percent_decode("..%2F..%2Fetc%2Fpasswd");
        assert_eq!(decoded, "../../etc/passwd");
        // No file stem contains a separator, so this matches nothing in any listing.
        assert!(decoded.contains('/'), "the decode must not hide what it produced");
    }

    /// ⚠ **A tokenless loopback server must refuse a forwarded request.**
    ///
    /// The exemption exists so local development needs no secret, and the deployment the
    /// hosting guide describes — TLS terminated by a reverse proxy, velmd on `127.0.0.1` —
    /// is *also* a loopback bind. Written the obvious way, with no token because "it is only
    /// on localhost", that publishes ~58 irreplaceable boards with no gate, and the startup
    /// check stays quiet because the address really is loopback.
    ///
    /// Both halves are the assertion: a plain local request is still served, and a forwarded
    /// one is not. Testing only the second would pass on a build that had simply removed the
    /// exemption, which is a different behaviour with a different cost.
    #[test]
    fn a_tokenless_server_can_tell_a_local_request_from_a_forwarded_one() {
        let local = std::collections::BTreeMap::from([
            ("host".to_owned(), "127.0.0.1:8787".to_owned()),
            ("user-agent".to_owned(), "curl/8".to_owned()),
        ]);
        assert!(!proxied(&local), "a genuine local request must still be answered");

        for marker in ["x-forwarded-for", "x-real-ip", "forwarded", "X-Forwarded-For"] {
            let through = std::collections::BTreeMap::from([
                ("host".to_owned(), "boards.example.com".to_owned()),
                (marker.to_owned(), "203.0.113.9".to_owned()),
            ]);
            assert!(proxied(&through), "{marker} must be recognised as a proxy");
        }
    }

    /// ⚠ The root is the picker. It was `index.html`, which opens one board — so the page
    /// that lists them was reachable only from inside a board somebody had already opened,
    /// and the address the hosting guide names landed on a placeholder list that the
    /// client's own code calls obsolete.
    /// ⚠ The three characters this must never eat, and the four it must.
    ///
    /// A board name is document content and reaches a log line. Mangling a real name is a
    /// smaller harm than letting a control character through, which is why the first version
    /// took the whole `200b..200f` block — but it took the two **joiners** with it, and those
    /// are orthography: every ZWJ emoji and every Persian word breaks at one.
    #[test]
    fn a_log_line_keeps_real_writing_and_loses_what_moves_it() {
        // Survive: joiners, a soft hyphen, and letters from scripts that genuinely run right
        // to left. An Arabic name is not an attack.
        for keep in ["👩\u{200d}💻 Notes", "مرحبا", "עברית", "می\u{200c}شود", "汽车 · 2020"] {
            assert_eq!(printable(keep), keep, "{keep:?} is writing, not a control");
        }
        // Do not: a newline, an escape, a bidi *override*, and a paragraph separator.
        assert_eq!(printable("a\nb"), "a.b");
        assert_eq!(printable("a\u{1b}[2Jb"), "a.[2Jb");
        assert_eq!(printable("a\u{202e}b"), "a.b");
        assert_eq!(printable("a\u{2029}b"), "a.b");
    }

    /// ⚠ The root has moved twice — `index.html`, then `boards.html`, now the home page — and
    /// each move left prose behind claiming the previous one. This test is named for what it
    /// asserts rather than for what the answer happens to be today, so the next move renames
    /// it rather than quietly changing a string inside a test called *"is the board list"*.
    #[test]
    fn the_root_is_the_page_a_stranger_should_land_on() {
        assert_eq!(static_target("/"), "home.html");
        // The two named routes: typed, bookmarked, or linked without an extension.
        assert_eq!(static_target("/signin"), "signin.html");
        assert_eq!(static_target("/boards"), "boards.html");
        // Every page keeps its own name too — every link the picker builds uses these.
        assert_eq!(static_target("/boards.html"), "boards.html");
        assert_eq!(static_target("/index.html"), "index.html");
        assert_eq!(static_target("/home.html"), "home.html");
        assert_eq!(static_target("/vellum_web_bg.wasm"), "vellum_web_bg.wasm");
        // ⚠ A named route must not be reachable with a traversal glued to it: these are exact
        // matches, so anything else falls through to the trim and then to `static_file`'s own
        // check, which is where the defence actually lives.
        assert_eq!(static_target("/signin/../boards"), "signin/../boards");
    }

    /// ⚠ **The bug this is here to stop coming back.** Every file in `web/dist` is served
    /// under a name that never changes, and `velmd` used to send no cache directive at all.
    /// Cloudflare therefore fell back to caching by *file extension* — four hours for `.js`,
    /// nothing for `.html` or `.wasm` — and injected `max-age=14400` into the browser too. For
    /// four hours after every deploy the client was assembled from two different commits: new
    /// markup, new wasm, last build's JavaScript. It healed by itself before it could be
    /// investigated, which is why it survived several deploys being blamed on the deploy
    /// script. A directive that says *"ask me"* is the whole fix; the ETag is what keeps
    /// asking cheap.
    #[test]
    fn the_bundle_is_never_reused_without_asking_first() {
        let headers = bundle_cache_headers(&etag_for(b"console.log(1)"));
        assert!(headers.iter().any(|h| h == "Cache-Control: no-cache"), "{headers:?}");
        assert!(headers.iter().any(|h| h.starts_with("ETag: \"")), "{headers:?}");
        // The failure mode, named: anything that lets a cache *reuse* without asking.
        for header in &headers {
            let lowered = header.to_ascii_lowercase();
            assert!(!lowered.contains("max-age"), "a reuse window came back: {header}");
            assert!(!lowered.contains("immutable"), "a reuse promise came back: {header}");
        }
    }

    /// The validator follows the bytes, not the clock — `git pull` and `build-web.sh` both
    /// rewrite mtimes on files whose contents did not move, and an mtime-derived tag would
    /// throw the 6.5 MB wasm away on every deploy for nothing.
    #[test]
    fn the_validator_is_the_bytes_and_nothing_else() {
        assert_eq!(etag_for(b"same"), etag_for(b"same"));
        assert_ne!(etag_for(b"same"), etag_for(b"different"));
        let tag = etag_for(b"same");
        assert!(tag.starts_with('"') && tag.ends_with('"'), "{tag} is not a quoted entity tag");
    }

    #[test]
    fn a_client_holding_the_file_already_is_told_so_and_not_sent_it_again() {
        let etag = etag_for(b"console.log(1)");
        let stale = etag_for(b"console.log(2)");
        assert!(holds_already(Some(&etag), &etag));
        // A weak prefix, and a list of candidates: both are the client saying it holds this.
        assert!(holds_already(Some(&format!("W/{etag}")), &etag));
        assert!(holds_already(Some(&format!("{stale}, {etag}")), &etag));
        // And the cases that must still send the file.
        assert!(!holds_already(Some(&stale), &etag));
        assert!(!holds_already(None, &etag));
        assert!(!holds_already(Some(&String::new()), &etag));
        // ⚠ `*` matches any *current* representation, so it must never be honoured here: a
        // client sending it would be handed a 304 for a file it has never seen.
        assert!(!holds_already(Some(&"*".to_owned()), &etag));
    }

    #[test]
    fn the_token_gates_the_boards_and_not_the_client() {
        for data in [
            "/api/v1/boards",
            "/api/v1/boards/products/snapshot",
            "/api/v1/blobs/0000000000000000000000000000000000000000000000000000000000000000",
        ] {
            assert!(needs_token(data), "{data} was left ungated");
        }
        for public in ["/", "/index.html", "/vellum_web.js", "/vellum_web_bg.wasm", "/selftest.js"] {
            assert!(!needs_token(public), "{public} was gated, so the client cannot load itself");
        }
    }

    /// ⚠ The NUL-padded token that used to authenticate.
    ///
    /// `(a.len() ^ b.len()) as u8` is zero whenever the lengths differ by a multiple of 256,
    /// and the loop padded the shorter side with zero bytes — so the real token followed by
    /// 256 NULs compared equal, and `%00` in a query string delivers them.
    #[test]
    fn a_token_with_padding_after_it_is_not_the_token() {
        let token = "a".repeat(64);
        let padded = format!("{token}{}", "\0".repeat(256));
        assert!(!same_secret(&padded, &token), "a 256-NUL suffix authenticated");
        assert!(!same_secret(&format!("{token}x"), &token));
        assert!(same_secret(&token, &token));
    }

    /// A log line written from an unauthenticated request cannot forge a line, clear a
    /// terminal, or run past its bound.
    #[test]
    fn a_client_report_cannot_write_control_characters_into_the_log() {
        let forged = printable("ok\nvelmd: /api/v1/boards: token accepted");
        assert!(!forged.contains('\n'), "a newline survived: {forged}");
        assert!(!printable("\u{1b}[2J").contains('\u{1b}'), "an escape survived");
        assert!(printable(&"x".repeat(9999)).chars().count() <= 1001);
        // A legitimate report keeps its own punctuation: the filter is about control
        // characters, and mangling `·` would cost the diagnostic to buy nothing.
        assert_eq!(printable("1306 items · 6.1% · 106fps"), "1306 items · 6.1% · 106fps");
    }

    /// ⚠ The guard is on the *shape* of the path, so it holds with no `HOME` at all — which
    /// is every systemd deployment, and was the whole hole.
    #[test]
    fn the_desktop_apps_own_directory_is_refused_however_home_is_set() {
        let live = Path::new("/Users/someone/Library/Application Support/Vellum/boards");
        let blobs = Path::new("/Users/someone/Library/Application Support/Vellum/blobs");
        assert!(refuse_live_data(&[live]).is_err(), "--data was allowed at the live directory");
        assert!(refuse_live_data(&[blobs]).is_err(), "--blobs was allowed at the live store");
        assert!(refuse_live_data(&[Path::new("/srv/velm/data/boards")]).is_ok());
        // Windows and Linux, and a path typed with different case.
        for live in [
            r"C:\Users\someone\AppData\Roaming\Vellum\boards",
            "/home/someone/.local/share/Vellum/blobs",
            "/Users/someone/Library/application support/vellum/boards",
        ] {
            assert!(refuse_live_data(&[Path::new(live)]).is_err(), "{live} was allowed");
        }
        // Open Bot Code's own folder for Velm is not the desktop app's.
        for fine in [
            "/Users/someone/Library/Application Support/CodeBot/velm/boards",
            r"C:\Users\someone\AppData\Roaming\CodeBot\velm\boards",
        ] {
            assert!(refuse_live_data(&[Path::new(fine)]).is_ok(), "{fine} was refused");
        }
    }

    #[test]
    fn a_blob_is_typed_from_its_bytes_because_its_name_is_a_hash() {
        assert_eq!(sniff(&[0x89, b'P', b'N', b'G', 13, 10, 26, 10]), "image/png");
        assert_eq!(sniff(&[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(sniff(b"RIFF____WEBPVP8 "), "image/webp");
        assert_eq!(sniff(&[0, 0, 1, 0, 1, 0]), "image/x-icon");
        assert_eq!(sniff(b"not a picture"), "application/octet-stream");
    }

    #[test]
    fn a_board_title_with_a_quote_in_it_stays_valid_json() {
        assert_eq!(json_string(r#"a "quoted" name"#), r#""a \"quoted\" name""#);
        assert_eq!(json_string("line\nbreak"), r#""line\nbreak""#);
        assert_eq!(json_string("tab\there"), r#""tab\there""#);
    }

    #[test]
    fn a_percent_encoded_report_decodes() {
        assert_eq!(percent_decode("1306%20items%20%C2%B7%206.1%25"), "1306 items · 6.1%");
        // ⚠ **This used to assert `"a b"`, and it was asserting the bug.** `+` means a space
        // only in `application/x-www-form-urlencoded`, a *body* encoding. Every caller here
        // builds its string with `encodeURIComponent`, which emits `%2B` for a plus and
        // `%20` for a space — so nothing ever wanted the form rule, and applying it made a
        // board named `C++ notes` unreachable by a hand-typed URL.
        assert_eq!(percent_decode("a+b"), "a+b");
        assert_eq!(percent_decode("a%2Bb"), "a+b");
        // A stray `%` is kept rather than swallowed: a report is a diagnostic, and losing a
        // character from one is worse than showing it oddly.
        assert_eq!(percent_decode("100% done"), "100% done");
    }
}
