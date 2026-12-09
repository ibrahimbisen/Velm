//! How `velmd` starts and stops when another program owns it.
//!
//! Open Bot Code runs `velmd serve --sidecar` as a child process. Three things follow from
//! that, and this module is all three:
//!
//! - **One writer per folder.** [`lock_data`] takes an exclusive OS lock on
//!   `<boards>/velmd.lock` for the life of the process. Two `velmd`s over one boards folder
//!   would be two SQLite writers over the same files, which is the one thing that corrupts a
//!   board. The lock is the kernel's (`flock` on Unix, `LockFileEx` on Windows), so it is
//!   released when the process ends **however** it ends, and a stale lock file left behind by
//!   a crash locks nothing. The file is never removed — RULE ZERO — and it does not need to
//!   be.
//! - **A clean stop.** [`Shutdown`] is the one place a stop is asked for: stdin reaching
//!   end-of-file ([`watch_stdin`]), the parent process ending ([`watch_parent`]), a signal or
//!   a console event ([`watch_signals`]), or `POST /api/v1/shutdown`. The accept loop in
//!   `serve.rs` stops taking connections, lets the running ones finish, and holds the board
//!   lock while the process ends, so no write is ever cut in half by our own exit.
//! - **A machine-readable answer.** The ready line, the error line and the stopped line are
//!   JSON on stdout, one object per line, built in [`ready_line`], [`error_line`] and
//!   [`stopped_line`]. In sidecar mode nothing else is written to stdout.

use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::serve::json_string;

/// The API generation this build answers. `1` is everything before the sidecar work; `2`
/// adds sidecar mode, the library revision, purge, duplicate, history, search and archives.
/// Reported in the ready line and on `/api/v1/health`, so a client can tell which routes
/// exist without probing each one.
pub const API: u32 = 2;

/// The name of the lock file, inside the boards folder.
pub const LOCK_FILE: &str = "velmd.lock";

/// `POST` here, with the token, stops a sidecar. A server that is not a sidecar answers 404:
/// a remote stop switch on an internet-facing server is not something anybody asked for.
pub const SHUTDOWN_PATH: &str = "/api/v1/shutdown";

/// Exit codes, from `sysexits.h` where one fits, so a host can tell "do not retry" from
/// "retry later" without parsing text.
pub mod exit {
    /// Stopped cleanly, for any of the reasons [`super::Shutdown`] knows.
    pub const CLEAN: u8 = 0;
    /// Anything else that stopped the start: cannot bind, cannot read a folder.
    pub const STARTUP: u8 = 1;
    /// `EX_USAGE`: bad arguments, a missing or weak token, a folder that is refused.
    /// Retrying with the same arguments cannot help.
    pub const USAGE: u8 = 64;
    /// `EX_TEMPFAIL`: another `velmd` holds this data folder. Retrying later can help.
    pub const LOCKED: u8 = 75;
}

/// A start that failed, with the exit code and the machine-readable code that go with it.
#[derive(Debug)]
pub struct Fatal {
    pub exit: u8,
    /// `"usage"`, `"data-locked"` or `"startup"`.
    pub code: &'static str,
    pub message: String,
}

impl Fatal {
    pub fn usage(message: impl Into<String>) -> Self {
        Self { exit: exit::USAGE, code: "usage", message: message.into() }
    }

    pub fn locked(message: impl Into<String>) -> Self {
        Self { exit: exit::LOCKED, code: "data-locked", message: message.into() }
    }

    pub fn startup(message: impl Into<String>) -> Self {
        Self { exit: exit::STARTUP, code: "startup", message: message.into() }
    }
}

impl std::fmt::Display for Fatal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Fatal {}

/// The line a host waits for before it sends anything.
pub fn ready_line(port: u16) -> String {
    format!(
        "{{\"velmd\":\"ready\",\"port\":{port},\"pid\":{},\"version\":{},\"sha\":{},\"url\":{},\
         \"api\":{API}}}",
        std::process::id(),
        json_string(env!("CARGO_PKG_VERSION")),
        json_string(env!("VELM_GIT_SHA")),
        json_string(&format!("http://127.0.0.1:{port}")),
    )
}

/// The line written instead of [`ready_line`] when the start fails.
pub fn error_line(fatal: &Fatal) -> String {
    format!(
        "{{\"velmd\":\"error\",\"code\":{},\"message\":{}}}",
        json_string(fatal.code),
        json_string(&fatal.message)
    )
}

/// The last line a clean stop writes.
pub fn stopped_line(reason: &str) -> String {
    format!("{{\"velmd\":\"stopped\",\"reason\":{}}}", json_string(reason))
}

/// Writes one protocol line to stdout and flushes it, so a host reading line by line sees it
/// at once rather than when a buffer happens to fill.
pub fn emit(line: &str) {
    use std::io::Write as _;
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

// ----- the stop ------------------------------------------------------------------------------

/// The one switch every way of stopping pulls.
///
/// The accept loop blocks inside `accept`, so setting a flag is not enough on its own: the
/// loop would not look at it until the next connection arrived. [`Shutdown::request`] also
/// opens one connection to the listener itself, which wakes the loop at once. That
/// connection carries no request and is dropped unanswered.
///
/// ⚠ **The flag and the wake address live under one lock, and that is the race this type
/// exists to close.** A stop can be asked for before the listener is bound — a signal during
/// start-up — and then there is nobody to wake. With two separate atomics the request could
/// read "no address yet" while the start-up read "not requested yet", and the loop would block
/// in `accept` with a stop pending. Under one lock one of the two always sees the other:
/// [`Shutdown::wake_at`] answers whether a stop was already asked for.
pub struct Shutdown {
    state: Mutex<StopState>,
    finished: AtomicBool,
}

#[derive(Default)]
struct StopState {
    requested: bool,
    reason: Option<&'static str>,
    wake: Option<SocketAddr>,
}

impl Shutdown {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { state: Mutex::new(StopState::default()), finished: AtomicBool::new(false) })
    }

    fn state(&self) -> std::sync::MutexGuard<'_, StopState> {
        // A poisoned lock still holds a usable flag; a stop must never be lost to a panic
        // somewhere else.
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Asks for a stop. The first reason given is the one reported; later calls only wake
    /// the loop again, which is harmless.
    pub fn request(&self, reason: &'static str) {
        let wake = {
            let mut state = self.state();
            state.requested = true;
            state.reason.get_or_insert(reason);
            state.wake
        };
        if let Some(addr) = wake {
            // Errors are ignored on purpose: if the listener is already gone, the loop it
            // would have woken is gone too.
            let _ = TcpStream::connect_timeout(&addr, Duration::from_secs(1));
        }
    }

    pub fn requested(&self) -> bool {
        self.state().requested
    }

    /// Why the stop was asked for, for the stopped line.
    pub fn reason(&self) -> &'static str {
        self.state().reason.unwrap_or("unknown")
    }

    /// Records where [`Self::request`] connects to wake the accept loop, and answers whether
    /// a stop was asked for before there was anything to wake — in which case the caller must
    /// not enter the loop at all.
    ///
    /// An unspecified bind address (`0.0.0.0`, `::`) is not something every platform will
    /// connect to — Windows refuses it — so the loopback address of the same family stands
    /// in for it, which reaches the same listener.
    pub fn wake_at(&self, bound: SocketAddr) -> bool {
        let ip = match bound.ip() {
            IpAddr::V4(v4) if v4.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(v6) if v6.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
            other => other,
        };
        let mut state = self.state();
        state.wake = Some(SocketAddr::new(ip, bound.port()));
        state.requested
    }

    /// Marks the drain as done. Read by the Windows console handler, which must not return
    /// before the drain has finished — Windows ends the process the moment it returns from
    /// a close, log-off or shut-down event.
    pub fn finish(&self) {
        self.finished.store(true, Ordering::SeqCst);
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn wait_finished(&self, limit: Duration) {
        let began = Instant::now();
        while !self.finished.load(Ordering::SeqCst) && began.elapsed() < limit {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

// ----- stdout belongs to the host ------------------------------------------------------------

/// Set once, before anything is printed, when another program reads stdout.
static STDOUT_IS_PROTOCOL: AtomicBool = AtomicBool::new(false);

/// From now on stdout carries protocol lines only, and everything [`say`] writes goes to
/// stderr instead. Called first thing in sidecar mode.
pub fn reserve_stdout() {
    STDOUT_IS_PROTOCOL.store(true, Ordering::SeqCst);
}

/// One line for the person running the server: stdout normally, stderr in sidecar mode.
///
/// The host reads stdout looking for one JSON line. It is written to skip lines that are not
/// JSON, but a banner line that happened to parse — or a client report that somebody crafted
/// to look like `{"velmd":"ready",...}` — must never reach it, so nothing but the protocol
/// goes there at all.
pub fn say(line: impl std::fmt::Display) {
    if STDOUT_IS_PROTOCOL.load(Ordering::SeqCst) {
        elog!("{line}");
    } else {
        out!("{line}");
    }
}

/// Takes `mutex` before `deadline`, or gives up.
///
/// Used at the very end of a stop to make sure no request is half way through a write while
/// the process ends. A poisoned lock is taken anyway: what matters here is exclusion, not the
/// unit value inside.
pub fn hold_until<T>(mutex: &Mutex<T>, deadline: Instant) -> Option<std::sync::MutexGuard<'_, T>> {
    loop {
        match mutex.try_lock() {
            Ok(guard) => return Some(guard),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => return Some(poisoned.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

// ----- one writer per folder -----------------------------------------------------------------

/// The held lock. Dropping it releases the lock; so does the process ending.
#[derive(Debug)]
pub struct DataLock {
    _file: std::fs::File,
    path: PathBuf,
}

impl DataLock {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Takes the exclusive lock on `<boards>/velmd.lock`, or says why not.
pub fn lock_data(boards: &Path) -> Result<DataLock, Fatal> {
    let path = boards.join(LOCK_FILE);
    // RULE ZERO: `create(true)` with `truncate(false)` opens the file if it is there and
    // makes an empty one if it is not. It never shortens anything: the lock file holds no
    // content, and nothing else in the boards folder can be reached by this name.
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|error| {
            Fatal::startup(format!("cannot open the lock file {}: {error}", path.display()))
        })?;
    match file.try_lock() {
        Ok(()) => Ok(DataLock { _file: file, path }),
        Err(std::fs::TryLockError::WouldBlock) => Err(Fatal::locked(format!(
            "another velmd is already serving {} (it holds {}); two writers over one board \
             folder is the one thing that corrupts a board, so this one is not starting",
            boards.display(),
            path.display()
        ))),
        Err(std::fs::TryLockError::Error(error)) => {
            Err(Fatal::startup(format!("cannot lock {}: {error}", path.display())))
        }
    }
}

// ----- stopping with the parent ----------------------------------------------------------------

/// Stops when stdin reaches end-of-file.
///
/// The host keeps stdin piped and never writes to it. When the host exits — cleanly, by a
/// crash, or by being killed — the operating system closes its end of the pipe and this read
/// returns end-of-file. That is the same on macOS, Linux and Windows (a broken pipe reads as
/// end-of-file in Rust's standard library on Windows), which is why it is the primary signal
/// and the process watch is the second.
///
/// Anything the host does write is read and ignored. A read error is treated as the end too:
/// a stdin that cannot be read is a parent that cannot be heard.
pub fn watch_stdin(shutdown: Arc<Shutdown>) -> std::io::Result<()> {
    std::thread::Builder::new().name("velmd-stdin".to_owned()).spawn(move || {
        let mut stdin = std::io::stdin();
        let mut buffer = [0u8; 256];
        loop {
            match stdin.read(&mut buffer) {
                Ok(0) => break,
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(error) => {
                    elog!("velmd: stdin could not be read ({error}); stopping");
                    break;
                }
            }
        }
        shutdown.request("stdin-eof");
    })?;
    Ok(())
}

/// Stops when the parent process ends.
///
/// - With `pid`, that process is watched: on Windows by waiting on a process handle opened
///   now (so a later re-use of the number cannot fool it), on Unix by asking every half
///   second whether the process still exists.
/// - Without `pid`, on Unix, the process this one was started by is watched: when it ends
///   this process is re-parented and `getppid` changes. Windows has no such signal, so
///   without `pid` there is no process watch there — stdin is the guard.
pub fn watch_parent(pid: Option<u32>, shutdown: Arc<Shutdown>) -> std::io::Result<()> {
    platform::watch_parent(pid, shutdown)
}

/// Stops on SIGTERM, SIGINT or SIGHUP (Unix), or on a console Ctrl-C, Ctrl-Break, close,
/// log-off or shut-down event (Windows).
///
/// ⚠ On Unix this must run **before any other thread is started**: it blocks the three
/// signals in the calling thread so that every thread started afterwards inherits the mask
/// and only the dedicated thread receives them through `sigwait`. A thread started earlier
/// would keep the default action, and a SIGTERM delivered to it would end the process
/// mid-request.
pub fn watch_signals(shutdown: Arc<Shutdown>) -> std::io::Result<()> {
    platform::watch_signals(shutdown)
}

#[cfg(unix)]
mod platform {
    use super::Shutdown;
    use std::sync::Arc;
    use std::time::Duration;

    pub fn watch_parent(pid: Option<u32>, shutdown: Arc<Shutdown>) -> std::io::Result<()> {
        let original = std::os::unix::process::parent_id();
        std::thread::Builder::new().name("velmd-parent".to_owned()).spawn(move || {
            loop {
                std::thread::sleep(Duration::from_millis(500));
                if shutdown.requested() {
                    return;
                }
                let gone = match pid {
                    Some(pid) => !alive(pid),
                    None => std::os::unix::process::parent_id() != original,
                };
                if gone {
                    shutdown.request("parent-exit");
                    return;
                }
            }
        })?;
        Ok(())
    }

    /// Whether a process with this id exists. `kill` with signal 0 sends nothing; it only
    /// checks. `EPERM` means it exists and belongs to somebody else, which is still alive.
    fn alive(pid: u32) -> bool {
        let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
        if pid <= 0 {
            return false;
        }
        // SAFETY: signal 0 performs no action on the target; `kill` only reports whether
        // the process exists and whether this one may signal it.
        let answer = unsafe { libc::kill(pid, 0) };
        answer == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    pub fn watch_signals(shutdown: Arc<Shutdown>) -> std::io::Result<()> {
        // SAFETY: `sigemptyset`/`sigaddset` only write into the set they are given, which is
        // a zeroed local of the right type; `pthread_sigmask` changes this thread's mask.
        let set = unsafe {
            let mut set: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut set);
            libc::sigaddset(&mut set, libc::SIGTERM);
            libc::sigaddset(&mut set, libc::SIGINT);
            libc::sigaddset(&mut set, libc::SIGHUP);
            let failed = libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
            if failed != 0 {
                return Err(std::io::Error::from_raw_os_error(failed));
            }
            set
        };
        std::thread::Builder::new().name("velmd-signals".to_owned()).spawn(move || {
            let mut seen = 0u32;
            loop {
                let mut signal: libc::c_int = 0;
                // SAFETY: `set` is a valid, initialised signal set and `signal` a valid
                // place for the answer. The signals are blocked in every thread, so this is
                // the only place they are delivered.
                let failed = unsafe { libc::sigwait(&set, &mut signal) };
                if failed != 0 {
                    continue;
                }
                seen += 1;
                if seen == 1 {
                    elog!("velmd: signal {signal} received; stopping cleanly");
                    shutdown.request("signal");
                } else {
                    // A second signal while the first stop is still draining is a person
                    // pressing Ctrl-C again. Every board write is one SQLite transaction, so
                    // ending now can lose an unanswered request but never a committed write.
                    elog!("velmd: second signal; stopping now");
                    std::process::exit(1);
                }
            }
        })?;
        Ok(())
    }
}

#[cfg(windows)]
mod platform {
    use super::Shutdown;
    use std::sync::{Arc, OnceLock};
    use std::time::Duration;

    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INVALID_PARAMETER, GetLastError, HANDLE, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Console::{
        CTRL_BREAK_EVENT, CTRL_C_EVENT, CTRL_CLOSE_EVENT, CTRL_LOGOFF_EVENT, CTRL_SHUTDOWN_EVENT,
        SetConsoleCtrlHandler,
    };
    use windows_sys::Win32::System::Threading::{
        INFINITE, OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };
    use windows_sys::core::BOOL;

    pub fn watch_parent(pid: Option<u32>, shutdown: Arc<Shutdown>) -> std::io::Result<()> {
        let Some(pid) = pid else { return Ok(()) };
        // SAFETY: `OpenProcess` takes plain values and returns a handle or null.
        let handle: HANDLE = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        if handle.is_null() {
            // SAFETY: reads this thread's last error, set by the call just above.
            let error = unsafe { GetLastError() };
            if error == ERROR_INVALID_PARAMETER {
                // No process has that id: the parent has already gone.
                shutdown.request("parent-exit");
                return Ok(());
            }
            elog!("velmd: cannot watch process {pid} (error {error}); stdin is the only guard");
            return Ok(());
        }
        // A raw handle is not `Send`; its value is, and it stays valid until closed below.
        let raw = handle as usize;
        std::thread::Builder::new().name("velmd-parent".to_owned()).spawn(move || {
            let handle = raw as HANDLE;
            // SAFETY: `handle` was opened above with SYNCHRONIZE access and is closed once,
            // here, after the wait.
            let waited = unsafe { WaitForSingleObject(handle, INFINITE) };
            unsafe { CloseHandle(handle) };
            if waited == WAIT_OBJECT_0 {
                shutdown.request("parent-exit");
            }
        })?;
        Ok(())
    }

    static TARGET: OnceLock<Arc<Shutdown>> = OnceLock::new();

    unsafe extern "system" fn on_console_event(kind: u32) -> BOOL {
        let Some(shutdown) = TARGET.get() else { return 0 };
        match kind {
            CTRL_C_EVENT | CTRL_BREAK_EVENT => {
                shutdown.request("signal");
                1
            }
            CTRL_CLOSE_EVENT | CTRL_LOGOFF_EVENT | CTRL_SHUTDOWN_EVENT => {
                shutdown.request("signal");
                // Windows ends the process as soon as this returns, so wait for the drain
                // (it is bounded at five seconds) before handing control back.
                shutdown.wait_finished(Duration::from_millis(4_500));
                1
            }
            _ => 0,
        }
    }

    pub fn watch_signals(shutdown: Arc<Shutdown>) -> std::io::Result<()> {
        let _ = TARGET.set(shutdown);
        // SAFETY: registers a handler with the signature the API requires; it lives for the
        // whole program because it is a plain function.
        let ok = unsafe { SetConsoleCtrlHandler(Some(on_console_event), 1) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        use std::sync::atomic::AtomicU64;
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("velmd-lifecycle-{name}-{n}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The lock is the kernel's and it is per open file, so a second attempt from this same
    /// process is refused exactly as a second process would be — and taking it again works
    /// once the first is dropped.
    #[test]
    fn a_folder_has_one_writer_at_a_time() {
        let dir = scratch("one-writer");
        let first = lock_data(&dir).expect("the first lock is granted");
        let second = lock_data(&dir).expect_err("a second lock was granted while the first held");
        assert_eq!(second.exit, exit::LOCKED);
        assert_eq!(second.code, "data-locked");
        drop(first);
        lock_data(&dir).expect("the lock was not released when its holder was dropped");
    }

    /// The lock file is opened, never truncated: whatever is in it survives a lock.
    #[test]
    fn taking_the_lock_does_not_shorten_the_lock_file() {
        let dir = scratch("no-truncate");
        let path = dir.join(LOCK_FILE);
        std::fs::write(&path, b"left by somebody").unwrap();
        let held = lock_data(&dir).expect("lock");
        assert_eq!(held.path(), path.as_path());
        drop(held);
        assert_eq!(std::fs::read(&path).unwrap(), b"left by somebody");
    }

    #[test]
    fn every_protocol_line_is_one_json_object() {
        for line in [
            ready_line(54321),
            error_line(&Fatal::locked("held \"by\" another\nprocess")),
            stopped_line("stdin-eof"),
        ] {
            assert!(!line.contains('\n'), "a protocol line spans two lines: {line}");
            let value: serde_json::Value =
                serde_json::from_str(&line).unwrap_or_else(|e| panic!("not JSON ({e}): {line}"));
            assert!(value["velmd"].is_string(), "no velmd key: {line}");
        }
        let ready: serde_json::Value = serde_json::from_str(&ready_line(54321)).unwrap();
        assert_eq!(ready["velmd"], "ready");
        assert_eq!(ready["port"], 54321);
        assert_eq!(ready["pid"], std::process::id());
        assert_eq!(ready["url"], "http://127.0.0.1:54321");
        assert_eq!(ready["api"], API);
        let error: serde_json::Value =
            serde_json::from_str(&error_line(&Fatal::usage("no token"))).unwrap();
        assert_eq!(error["code"], "usage");
    }

    /// The first reason wins, so the stopped line names what actually started the stop
    /// rather than whatever arrived during the drain.
    #[test]
    fn the_first_reason_for_a_stop_is_the_one_reported() {
        let shutdown = Shutdown::new();
        assert!(!shutdown.requested());
        assert_eq!(shutdown.reason(), "unknown");
        shutdown.request("stdin-eof");
        shutdown.request("signal");
        assert!(shutdown.requested());
        assert_eq!(shutdown.reason(), "stdin-eof");
    }

    /// A request wakes a listener blocked in `accept`, which is the whole reason it connects.
    #[test]
    fn a_stop_wakes_a_listener_blocked_in_accept() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let shutdown = Shutdown::new();
        shutdown.wake_at(listener.local_addr().unwrap());
        let asking = Arc::clone(&shutdown);
        let waker = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            asking.request("shutdown-route");
        });
        let (_woken, _) = listener.accept().expect("the stop did not wake accept");
        assert!(shutdown.requested());
        waker.join().unwrap();
    }

    /// A stop asked for before the listener exists — a signal during start-up — has nobody to
    /// wake. `wake_at` reports it, so the start-up skips the accept loop instead of blocking
    /// in it with a stop pending.
    #[test]
    fn a_stop_asked_for_before_the_bind_is_not_lost() {
        let shutdown = Shutdown::new();
        shutdown.request("signal");
        assert!(shutdown.wake_at("127.0.0.1:9".parse().unwrap()), "the early stop was lost");
        assert_eq!(shutdown.reason(), "signal");
    }

    /// An unspecified bind is woken through loopback, which every platform will connect to.
    #[test]
    fn an_unspecified_bind_is_woken_through_loopback() {
        let shutdown = Shutdown::new();
        assert!(!shutdown.wake_at("0.0.0.0:8787".parse().unwrap()));
        assert_eq!(shutdown.state().wake, Some("127.0.0.1:8787".parse().unwrap()));
    }

    #[test]
    fn a_lock_that_is_held_is_given_up_at_the_deadline() {
        let mutex = Mutex::new(());
        let held = mutex.lock().unwrap();
        let began = Instant::now();
        assert!(hold_until(&mutex, Instant::now() + Duration::from_millis(50)).is_none());
        assert!(began.elapsed() >= Duration::from_millis(50));
        drop(held);
        assert!(hold_until(&mutex, Instant::now()).is_some());
    }
}
