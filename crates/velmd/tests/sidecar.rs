//! The sidecar, as the program that starts it sees it: the real binary, spawned with a token in
//! its environment, spoken to over loopback, and stopped each way `docs/embed/sidecar.md` says
//! it can be stopped.
//!
//! Every test makes its own data folder under the system temp directory and **never removes
//! it** — `rule_zero.rs` scans this file too, and there is no exemption for tests. A test that
//! fails leaves its folder behind to be read.
//!
//! The pages the link-preview test fetches are served by the test itself on loopback, so
//! nothing here touches the network.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{Value, json};
use vellum_doc::{Board, ItemKind, NewItem, Placement, StyledText, Version};
use vellum_store::BoardDb;

/// Long enough for a sidecar (at least 32 characters), printable, no spaces.
const TOKEN: &str = "velmd-sidecar-test-0123456789abcdef0123456789abcdef";
/// The app origin every sidecar here is started with.
const APP: &str = "http://localhost:5173";
/// How long anything in here waits before calling it a hang.
const WAIT: Duration = Duration::from_secs(30);

// ----- harness ---------------------------------------------------------------------------

/// A folder for one test, unique per call and never cleared.
fn scratch(name: &str) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir()
        .join(format!("velmd-sidecar-{name}-{}-{n}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A started velmd, with its stdout as lines and its stderr collected for failure messages.
struct Running {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: Receiver<String>,
    stderr: Arc<Mutex<String>>,
}

fn launch(args: &[&str], token: Option<&str>) -> Running {
    let mut command = Command::new(env!("CARGO_BIN_EXE_velmd"));
    command
        .arg("serve")
        .args(args)
        .env_remove("VELMD_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(token) = token {
        command.env("VELMD_TOKEN", token);
    }
    let mut child = command.spawn().expect("the velmd binary starts");
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();

    let (lines, received) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if lines.send(line).is_err() {
                break;
            }
        }
    });
    let log = Arc::new(Mutex::new(String::new()));
    let sink = Arc::clone(&log);
    thread::spawn(move || {
        for line in BufReader::new(stderr).lines() {
            let Ok(line) = line else { break };
            let mut log = sink.lock().unwrap();
            log.push_str(&line);
            log.push('\n');
        }
    });
    Running { child, stdin, stdout: received, stderr: log }
}

impl Running {
    fn log(&self) -> String {
        self.stderr.lock().unwrap().clone()
    }

    /// Waits for the process to end; answers its exit status and its last stdout line, as JSON.
    fn wait_exit(&mut self) -> (ExitStatus, Value) {
        let deadline = Instant::now() + WAIT;
        let status = loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                break status;
            }
            assert!(Instant::now() < deadline, "velmd did not stop; its log:\n{}", self.log());
            thread::sleep(Duration::from_millis(25));
        };
        let mut last = Value::Null;
        while let Ok(line) = self.stdout.recv_timeout(Duration::from_secs(5)) {
            last = serde_json::from_str(&line)
                .unwrap_or_else(|_| panic!("a stdout line that is not JSON: {line}"));
        }
        (status, last)
    }
}

impl Drop for Running {
    /// A test that failed half way must not leave a server behind. Stopping a process is not
    /// removing a file.
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

/// Runs velmd to its end — for the starts that are meant to fail.
fn run_to_end(args: &[&str], token: Option<&str>) -> (ExitStatus, Value) {
    launch(args, token).wait_exit()
}

/// A sidecar that said it was ready.
struct Sidecar {
    running: Running,
    ready: Value,
    port: u16,
    dir: PathBuf,
}

impl Sidecar {
    fn start(dir: &Path) -> Self {
        Self::start_with(dir, &[])
    }

    fn start_with(dir: &Path, extra: &[&str]) -> Self {
        let folder = dir.to_str().unwrap();
        let mut args = vec!["--sidecar", "--data-dir", folder, "--port", "0", "--app-origin", APP];
        args.extend_from_slice(extra);
        let running = launch(&args, Some(TOKEN));
        let line = running
            .stdout
            .recv_timeout(WAIT)
            .unwrap_or_else(|_| panic!("no ready line; the log:\n{}", running.log()));
        let ready: Value = serde_json::from_str(&line)
            .unwrap_or_else(|_| panic!("the first stdout line is not JSON: {line}"));
        assert_eq!(ready["velmd"], "ready", "{line}\nthe log:\n{}", running.log());
        let port = u16::try_from(ready["port"].as_u64().unwrap()).unwrap();
        Self { running, ready, port, dir: dir.to_path_buf() }
    }

    fn call(&self, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> Reply {
        let bearer = format!("Bearer {TOKEN}");
        let mut all = vec![("Authorization", bearer.as_str())];
        all.extend_from_slice(headers);
        request(self.port, method, path, &all, body)
    }

    fn get(&self, path: &str) -> Reply {
        self.call("GET", path, &[], b"")
    }

    fn post_json(&self, path: &str, body: &str) -> Reply {
        self.call("POST", path, &[("Content-Type", "application/json")], body.as_bytes())
    }

    fn post_bytes(&self, path: &str, content_type: &str, body: &[u8]) -> Reply {
        self.call("POST", path, &[("Content-Type", content_type)], body)
    }

    fn stop(&mut self) -> (ExitStatus, Value) {
        assert_eq!(self.call("POST", "/api/v1/shutdown", &[], b"").status, 202);
        self.running.wait_exit()
    }
}

/// One HTTP exchange, as it came off the socket.
struct Reply {
    status: u16,
    head: String,
    body: Vec<u8>,
}

impl Reply {
    fn header(&self, name: &str) -> Option<String> {
        self.head.lines().skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim().eq_ignore_ascii_case(name).then(|| value.trim().to_owned())
        })
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body)
            .unwrap_or_else(|_| panic!("not JSON ({}): {}", self.status, self.text()))
    }
}

/// A plain HTTP/1.1 request on its own connection. `Host` is the loopback address unless the
/// caller names another.
fn request(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> Reply {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    let mut head = format!("{method} {path} HTTP/1.1\r\n");
    if !headers.iter().any(|(key, _)| key.eq_ignore_ascii_case("host")) {
        head.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
    }
    for (key, value) in headers {
        head.push_str(&format!("{key}: {value}\r\n"));
    }
    head.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", body.len()));
    stream.write_all(head.as_bytes()).unwrap();
    stream.write_all(body).unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").expect("a whole response");
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let status = head.split(' ').nth(1).and_then(|code| code.parse().ok()).expect("a status");
    Reply { status, head, body: raw[split + 4..].to_vec() }
}

/// Percent-encodes everything but the unreserved characters, as `encodeURIComponent` does.
fn encoded(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                char::from(byte).to_string()
            }
            other => format!("%{other:02X}"),
        })
        .collect()
}

// ----- board helpers ---------------------------------------------------------------------

/// `POST /api/v1/boards` — a new board; answers its id.
fn create(sidecar: &Sidecar, name: &str) -> String {
    let made = sidecar.post_bytes("/api/v1/boards", "text/plain", name.as_bytes());
    assert_eq!(made.status, 200, "{}", made.text());
    made.json()["id"].as_str().unwrap().to_owned()
}

fn snapshot(sidecar: &Sidecar, id: &str) -> Board {
    let bytes = sidecar.get(&format!("/api/v1/boards/{}/snapshot", encoded(id)));
    assert_eq!(bytes.status, 200, "{}", bytes.text());
    Board::from_bytes(&bytes.body).unwrap()
}

/// What a tab does to add one sticky: read the board, change it, send the change.
fn add_sticky(sidecar: &Sidecar, id: &str, text: &str) {
    let mut board = snapshot(sidecar, id);
    let seen = board.version();
    board
        .add(NewItem::new(
            ItemKind::Sticky { text: StyledText::plain(text), background: None },
            Placement::new(0.0, 0.0, 199.0, 228.0),
        ))
        .unwrap();
    let delta = board.export_since(&seen).unwrap();
    let version = seen.encode();
    let mut frame = u32::try_from(version.len()).unwrap().to_le_bytes().to_vec();
    frame.extend_from_slice(&version);
    frame.extend_from_slice(&delta);
    let synced = sidecar.post_bytes(
        &format!("/api/v1/boards/{}/sync", encoded(id)),
        "application/octet-stream",
        &frame,
    );
    assert_eq!(synced.status, 200, "{}", synced.text());
}

/// The ids `GET /api/v1/boards` lists.
fn listed(sidecar: &Sidecar) -> Vec<String> {
    let boards = sidecar.get("/api/v1/boards");
    assert_eq!(boards.status, 200);
    boards.json().as_array().unwrap().iter().map(|b| b["id"].as_str().unwrap().to_owned()).collect()
}

/// Files boards in Recently deleted, the way the desktop's filing push does.
fn trash(sidecar: &Sidecar, ids: &[&str]) {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
    let trashed: Vec<Value> =
        ids.iter().map(|id| json!({ "path": format!("{id}.vellum"), "at": now })).collect();
    let wrote = sidecar.post_json("/api/v1/library", &json!({ "trashed": trashed }).to_string());
    assert_eq!(wrote.status, 204, "{}", wrote.text());
}

// ----- start, ready line, gate -----------------------------------------------------------

#[test]
fn it_says_ready_in_one_json_line_with_its_port_pid_and_version() {
    let dir = scratch("ready");
    let sidecar = Sidecar::start(&dir);
    let ready = &sidecar.ready;
    assert!(sidecar.port > 0);
    assert_eq!(ready["pid"].as_u64(), Some(u64::from(sidecar.running.child.id())));
    assert_eq!(ready["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(ready["api"], 2);
    assert_eq!(ready["url"], format!("http://127.0.0.1:{}", sidecar.port));
    assert!(ready["sha"].is_string());
    // It made the folders it was pointed at.
    assert!(dir.join("boards").is_dir() && dir.join("blobs").is_dir());
    // The banner went to stderr: nothing followed the ready line on stdout.
    assert!(sidecar.running.stdout.recv_timeout(Duration::from_millis(300)).is_err());
    let deadline = Instant::now() + WAIT;
    while !sidecar.running.log().contains("velmd") {
        assert!(Instant::now() < deadline, "no banner on stderr");
        thread::sleep(Duration::from_millis(25));
    }

    // Health answers without the token, and says which process and which mode it is.
    let health = request(sidecar.port, "GET", "/api/v1/health", &[], b"");
    assert_eq!(health.status, 200);
    let health = health.json();
    assert_eq!(health["mode"], "sidecar");
    assert_eq!(health["pid"], ready["pid"]);
    assert_eq!(health["api"], 2);
}

#[test]
fn every_api_route_needs_the_token_even_from_loopback() {
    let sidecar = Sidecar::start(&scratch("token"));
    for path in ["/api/v1/boards", "/api/v1/library", "/api/v1/search?q=x", "/api/v1/archives"] {
        assert_eq!(request(sidecar.port, "GET", path, &[], b"").status, 401, "{path}");
        let wrong = [("Authorization", "Bearer not-the-token-not-the-token-not-the-token")];
        assert_eq!(request(sidecar.port, "GET", path, &wrong, b"").status, 401, "{path}");
        assert_eq!(sidecar.get(path).status, 200, "{path}");
    }
    let unauthorised = request(sidecar.port, "POST", "/api/v1/boards", &[], b"Sneaky");
    assert_eq!(unauthorised.status, 401);
    assert!(listed(&sidecar).is_empty(), "a board was made without the token");

    // Accounts are off in a sidecar: nobody is signed in, and nothing can sign in.
    assert_eq!(sidecar.get("/api/v1/whoami").status, 401);
    let sign_in = sidecar.post_json("/api/v1/session", r#"{"name":"a","password":"b"}"#);
    assert_eq!(sign_in.status, 403);
}

#[test]
fn a_request_addressed_to_another_host_is_refused() {
    let sidecar = Sidecar::start(&scratch("host"));
    let port = sidecar.port;
    let rebound = format!("evil.example:{port}");
    let refused = sidecar.call("GET", "/api/v1/boards", &[("Host", &rebound)], b"");
    assert_eq!(refused.status, 421);
    for host in [format!("localhost:{port}"), format!("[::1]:{port}"), format!("127.0.0.1:{port}")]
    {
        assert_eq!(sidecar.call("GET", "/api/v1/boards", &[("Host", &host)], b"").status, 200);
    }
}

#[test]
fn only_a_listed_origin_is_answered_across_origins() {
    let sidecar = Sidecar::start(&scratch("cors"));
    let asks = [
        ("Origin", APP),
        ("Access-Control-Request-Method", "POST"),
        ("Access-Control-Request-Headers", "authorization, content-type, if-match"),
    ];
    let preflight = request(sidecar.port, "OPTIONS", "/api/v1/library", &asks, b"");
    assert_eq!(preflight.status, 204);
    assert_eq!(preflight.header("access-control-allow-origin").as_deref(), Some(APP));
    assert_eq!(preflight.header("access-control-max-age").as_deref(), Some("600"));
    let allowed = preflight.header("access-control-allow-headers").unwrap().to_ascii_lowercase();
    for header in ["authorization", "content-type", "if-match"] {
        assert!(allowed.contains(header), "{header} is not allowed: {allowed}");
    }
    assert!(preflight.header("vary").unwrap_or_default().contains("Origin"));

    let stranger = [("Origin", "https://evil.example"), ("Access-Control-Request-Method", "POST")];
    let refused = request(sidecar.port, "OPTIONS", "/api/v1/library", &stranger, b"");
    assert!(refused.header("access-control-allow-origin").is_none());

    let read = sidecar.call("GET", "/api/v1/library", &[("Origin", APP)], b"");
    assert_eq!(read.header("access-control-allow-origin").as_deref(), Some(APP));
    let exposed = read.header("access-control-expose-headers").unwrap().to_ascii_lowercase();
    assert!(exposed.contains("etag") && exposed.contains("x-velm-import"), "{exposed}");
}

/// Private Network Access: a Chromium host may ask, in the preflight, whether this loopback
/// server agrees to be reached from the page. The app's own origin is told yes; nobody else is.
#[test]
fn the_app_origin_may_reach_it_as_a_private_network_server() {
    let sidecar = Sidecar::start(&scratch("pna"));
    let asks = |origin: &'static str| {
        [
            ("Origin", origin),
            ("Access-Control-Request-Method", "GET"),
            ("Access-Control-Request-Headers", "authorization"),
            ("Access-Control-Request-Private-Network", "true"),
        ]
    };
    let app = request(sidecar.port, "OPTIONS", "/api/v1/boards", &asks(APP), b"");
    assert_eq!(app.status, 204);
    assert_eq!(app.header("access-control-allow-private-network").as_deref(), Some("true"));

    let stranger = asks("https://evil.example");
    let refused = request(sidecar.port, "OPTIONS", "/api/v1/boards", &stranger, b"");
    assert!(refused.header("access-control-allow-private-network").is_none());
    assert!(refused.header("access-control-allow-origin").is_none());

    // Not asked, not answered.
    let plain = [("Origin", APP), ("Access-Control-Request-Method", "GET")];
    let quiet = request(sidecar.port, "OPTIONS", "/api/v1/boards", &plain, b"");
    assert!(quiet.header("access-control-allow-private-network").is_none());
}

// ----- stopping ----------------------------------------------------------------------------

#[test]
fn closing_stdin_stops_it_cleanly() {
    let mut sidecar = Sidecar::start(&scratch("stdin"));
    drop(sidecar.running.stdin.take());
    let (status, last) = sidecar.running.wait_exit();
    assert_eq!(status.code(), Some(0), "{}", sidecar.running.log());
    assert_eq!(last["velmd"], "stopped");
    assert_eq!(last["reason"], "stdin-eof");
}

#[test]
fn the_shutdown_route_stops_it_and_needs_the_token() {
    let mut sidecar = Sidecar::start(&scratch("route"));
    assert_eq!(request(sidecar.port, "POST", "/api/v1/shutdown", &[], b"").status, 401);
    assert_eq!(sidecar.get("/api/v1/shutdown").status, 405);
    assert_eq!(sidecar.get("/api/v1/boards").status, 200, "a refused stop stopped it");
    let (status, last) = sidecar.stop();
    assert_eq!(status.code(), Some(0), "{}", sidecar.running.log());
    assert_eq!(last["reason"], "shutdown-route");
}

/// Something to watch with `--parent-pid` that the test can end at will.
///
/// It holds none of the test's pipes — a `sleep` that inherited the test's stdout would keep
/// `cargo test`'s output open for five minutes after a failure — and it is killed when
/// dropped, so a test that failed half way leaves neither it nor the velmd watching it behind.
struct StandInParent(Child);

impl StandInParent {
    fn id(&self) -> u32 {
        self.0.id()
    }

    /// Kills it and reaps it: gone, rather than a zombie that still answers to its pid.
    fn end(&mut self) {
        self.0.kill().unwrap();
        self.0.wait().unwrap();
    }
}

impl Drop for StandInParent {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(None)) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

fn stand_in_parent() -> StandInParent {
    #[cfg(unix)]
    let mut command = Command::new("sleep");
    #[cfg(unix)]
    command.arg("300");
    #[cfg(windows)]
    let mut command = Command::new("ping");
    #[cfg(windows)]
    command.args(["-n", "300", "127.0.0.1"]);
    let child = command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    StandInParent(child.unwrap())
}

#[test]
fn it_stops_when_the_process_it_watches_ends() {
    let mut parent = stand_in_parent();
    let pid = parent.id().to_string();
    let mut sidecar =
        Sidecar::start_with(&scratch("parent"), &["--parent-pid", &pid, "--no-stdin-watch"]);
    assert_eq!(sidecar.get("/api/v1/boards").status, 200);
    parent.end();
    let (status, last) = sidecar.running.wait_exit();
    assert_eq!(status.code(), Some(0), "{}", sidecar.running.log());
    assert_eq!(last["reason"], "parent-exit");
}

#[cfg(unix)]
#[test]
fn a_terminate_signal_stops_it_cleanly() {
    let mut sidecar = Sidecar::start(&scratch("signal"));
    let pid = sidecar.running.child.id().to_string();
    assert!(Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
    let (status, last) = sidecar.running.wait_exit();
    assert_eq!(status.code(), Some(0), "{}", sidecar.running.log());
    assert_eq!(last["reason"], "signal");
}

/// The promise a host relies on when it stops velmd and starts it again: every answered write
/// is on disk, every board file was closed (no crash mark), and the folder is free at once.
#[test]
fn a_stop_leaves_every_board_written_and_closed() {
    let dir = scratch("flush");
    let mut sidecar = Sidecar::start(&dir);
    let id = create(&sidecar, "Flushed");
    add_sticky(&sidecar, &id, "kept");
    let (status, _) = sidecar.stop();
    assert_eq!(status.code(), Some(0));

    let path = dir.join("boards").join(format!("{id}.vellum"));
    let mut db = BoardDb::open(&path).unwrap();
    assert!(db.recovery().is_clean(), "the board was left open: the next start reports a crash");
    assert_eq!(db.load().unwrap().unwrap().item_count(), 1);
    drop(db);

    let again = Sidecar::start(&dir);
    assert_eq!(snapshot(&again, &id).item_count(), 1);
}

/// A request already being answered when the stop arrives is finished, not cut off.
#[test]
fn a_request_in_flight_is_finished_before_it_stops() {
    let site = Site::start();
    let mut sidecar = Sidecar::start(&scratch("drain"));
    let url = format!("http://127.0.0.1:{}/slow", site.port);
    let port = sidecar.port;
    let path = format!("/api/v1/link-preview?url={}", encoded(&url));
    let in_flight = thread::spawn(move || {
        let bearer = format!("Bearer {TOKEN}");
        request(port, "GET", &path, &[("Authorization", &bearer)], b"")
    });
    // velmd is inside the request once the page is asked for.
    site.asked.recv_timeout(WAIT).expect("velmd fetched the page");
    let (status, last) = sidecar.stop();
    let answered = in_flight.join().unwrap();
    assert_eq!(answered.status, 200, "{}", answered.text());
    assert_eq!(answered.json()["title"], "Slow page");
    assert_eq!(status.code(), Some(0), "{}", sidecar.running.log());
    assert_eq!(last["reason"], "shutdown-route");
}

/// When the app that started velmd dies, the pipes it held for velmd's stdout and stderr close
/// with it. Every later log line is then a write to a closed pipe — and must cost nothing: a
/// panic would cut a request off, poison a lock, and turn the clean stop into a crash.
#[test]
fn it_stops_cleanly_when_nobody_reads_its_output_any_more() {
    let dir = scratch("orphan");
    let mut child = Command::new(env!("CARGO_BIN_EXE_velmd"))
        .args(["serve", "--sidecar", "--data-dir", dir.to_str().unwrap(), "--port", "0"])
        .env("VELMD_TOKEN", TOKEN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready).unwrap();
    let ready: Value = serde_json::from_str(&ready).unwrap();
    let port = u16::try_from(ready["port"].as_u64().unwrap()).unwrap();
    // Both readers gone, as when the parent process ends.
    drop(child.stderr.take());

    // A request that logs: a version vector that will not decode.
    let bearer = format!("Bearer {TOKEN}");
    let mut frame = 3u32.to_le_bytes().to_vec();
    frame.extend_from_slice(&[0xff, 0xff, 0xff]);
    let headers =
        [("Authorization", bearer.as_str()), ("Content-Type", "application/octet-stream")];
    let answered = request(port, "POST", "/api/v1/boards/nothing-here/sync", &headers, &frame);
    assert_eq!(answered.status, 404);
    assert_eq!(request(port, "GET", "/api/v1/health", &[], b"").status, 200, "it died logging");

    drop(child.stdin.take());
    let deadline = Instant::now() + WAIT;
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("velmd did not stop");
        }
        thread::sleep(Duration::from_millis(25));
    };
    assert_eq!(status.code(), Some(0), "a closed stderr turned the stop into a crash");
}

/// The app's death as velmd meets it, with its exit code still readable: the process it was
/// told to watch ends, and every pipe the app held — stdout, stderr — is already closed, so the
/// stop is logged into nothing. It must still be exit 0. A panic is exit 101.
#[test]
fn when_its_parent_dies_it_exits_zero_with_nobody_reading_its_output() {
    let dir = scratch("parent-gone");
    let mut parent = stand_in_parent();
    let mut child = Command::new(env!("CARGO_BIN_EXE_velmd"))
        .args(["serve", "--sidecar", "--data-dir", dir.to_str().unwrap(), "--port", "0"])
        .args(["--parent-pid", &parent.id().to_string(), "--no-stdin-watch"])
        .env("VELMD_TOKEN", TOKEN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready).unwrap();
    let ready: Value = serde_json::from_str(&ready).unwrap();
    let port = u16::try_from(ready["port"].as_u64().unwrap()).unwrap();
    drop(child.stderr.take());

    // Something worth keeping, then a request that logs into the closed stderr.
    let bearer = format!("Bearer {TOKEN}");
    let auth = ("Authorization", bearer.as_str());
    let made = request(port, "POST", "/api/v1/boards", &[auth], b"Kept");
    assert_eq!(made.status, 200);
    let id = made.json()["id"].as_str().unwrap().to_owned();
    let mut frame = 3u32.to_le_bytes().to_vec();
    frame.extend_from_slice(&[0xff, 0xff, 0xff]);
    let octets = ("Content-Type", "application/octet-stream");
    assert_eq!(
        request(port, "POST", "/api/v1/boards/missing/sync", &[auth, octets], &frame).status,
        404
    );

    parent.end();
    let deadline = Instant::now() + WAIT;
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("velmd outlived the process it watches");
        }
        thread::sleep(Duration::from_millis(25));
    };
    assert_eq!(status.code(), Some(0), "the stop after the parent died was not clean");
    let board = BoardDb::open(dir.join("boards").join(format!("{id}.vellum"))).unwrap();
    assert!(board.recovery().is_clean(), "a board was left open");
}

/// Not a test: the stand-in app [`when_the_app_is_killed_velmd_stops_and_frees_its_folder`]
/// starts by running this test binary again. It starts velmd the way Open Bot Code does —
/// every pipe held, `--parent-pid` its own pid — says which velmd that is, and then holds on
/// until it is killed. (Or until its own stdin closes, so that a test that failed half way
/// does not leave it, and its velmd, behind.)
#[test]
#[ignore = "the stand-in app another test starts and kills; does nothing on its own"]
fn stand_in_app() {
    let Ok(dir) = std::env::var("VELMD_STAND_IN_APP_DATA") else { return };
    let mut velmd = Command::new(env!("CARGO_BIN_EXE_velmd"))
        .args(["serve", "--sidecar", "--data-dir", &dir, "--port", "0"])
        .args(["--parent-pid", &std::process::id().to_string()])
        .env("VELMD_TOKEN", TOKEN)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut ready = String::new();
    BufReader::new(velmd.stdout.as_mut().unwrap()).read_line(&mut ready).unwrap();
    println!("STAND-IN {} {}", velmd.id(), ready.trim());
    std::io::stdout().flush().unwrap();
    // velmd's pipes all stay open, and nothing here reads its stderr or writes its stdin: an
    // app that never logs would not.
    let _ = std::io::stdin().read_to_end(&mut Vec::new());
    drop(velmd);
}

/// The whole thing, for real: the app that started velmd — and holds its stdin, stdout and
/// stderr — is killed outright, with no chance to stop anything. velmd must notice, finish,
/// and give the data folder back, leaving every board closed. (Its exit code goes to whoever
/// inherits it, not to this test; the test above reads it.)
#[test]
fn when_the_app_is_killed_velmd_stops_and_frees_its_folder() {
    let dir = scratch("killed-app");
    let mut app = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "stand_in_app", "--nocapture", "--test-threads=1"])
        .env("VELMD_STAND_IN_APP_DATA", &dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    // Read on a thread, so that a stand-in that never says anything fails this test after
    // WAIT rather than hanging it.
    let stdout = app.stdout.take().unwrap();
    let (said_tx, said) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            // Not `strip_prefix`: libtest has already written "test stand_in_app ... " on
            // this line, and the stand-in's own words come after it.
            if let Some((_, rest)) = line.split_once("STAND-IN ") {
                let _ = said_tx.send(rest.to_owned());
                break;
            }
        }
    });
    let Ok(said) = said.recv_timeout(WAIT) else {
        let _ = app.kill();
        panic!("the stand-in app never said which velmd it started");
    };
    let (_, ready) = said.split_once(' ').unwrap();
    let ready: Value = serde_json::from_str(ready).unwrap();
    let port = u16::try_from(ready["port"].as_u64().unwrap()).unwrap();
    let bearer = format!("Bearer {TOKEN}");
    let made = request(port, "POST", "/api/v1/boards", &[("Authorization", &bearer)], b"Kept");
    assert_eq!(made.status, 200);
    let id = made.json()["id"].as_str().unwrap().to_owned();

    // SIGKILL on Unix, TerminateProcess on Windows: nothing in the app runs on the way out.
    app.kill().unwrap();
    app.wait().unwrap();

    // The folder is free once velmd has gone: the lock is the process's own.
    let folder = dir.to_str().unwrap();
    let deadline = Instant::now() + WAIT;
    let next = loop {
        let mut next = launch(&["--sidecar", "--data-dir", folder, "--port", "0"], Some(TOKEN));
        let line = next.stdout.recv_timeout(WAIT).expect("a ready or an error line");
        let said: Value = serde_json::from_str(&line).unwrap();
        if said["velmd"] == "ready" {
            break (next, said);
        }
        assert_eq!(said["code"], "data-locked", "{line}");
        let _ = next.wait_exit();
        assert!(Instant::now() < deadline, "velmd outlived the app that started it");
        thread::sleep(Duration::from_millis(100));
    };
    let (mut next, said) = next;
    let next_port = u16::try_from(said["port"].as_u64().unwrap()).unwrap();
    let snapshot = request(
        next_port,
        "GET",
        &format!("/api/v1/boards/{id}/snapshot"),
        &[("Authorization", &bearer)],
        b"",
    );
    assert_eq!(snapshot.status, 200, "the board made before the kill is gone");
    // The second velmd only read the board, so the mark a crash would leave is still the
    // first one's — and a read does not clear it.
    drop(next.stdin.take());
    assert_eq!(next.wait_exit().0.code(), Some(0));
    let board = BoardDb::open(dir.join("boards").join(format!("{id}.vellum"))).unwrap();
    assert!(board.recovery().is_clean(), "the killed app's velmd left a board open");
}

// ----- starts that fail ------------------------------------------------------------------

#[test]
fn a_second_velmd_on_the_same_folder_exits_75() {
    let dir = scratch("locked");
    let first = Sidecar::start(&dir);
    let folder = dir.to_str().unwrap();
    let (status, line) =
        run_to_end(&["--sidecar", "--data-dir", folder, "--port", "0"], Some(TOKEN));
    assert_eq!(status.code(), Some(75));
    assert_eq!(line["velmd"], "error");
    assert_eq!(line["code"], "data-locked");
    // The first one is untouched.
    assert_eq!(first.get("/api/v1/boards").status, 200);
}

#[test]
fn bad_arguments_exit_64_with_a_usage_line() {
    let dir = scratch("usage");
    let folder = dir.to_str().unwrap();
    let cases: [(&[&str], Option<&str>); 7] = [
        (&["--sidecar", "--data-dir", folder], None),
        (&["--sidecar", "--data-dir", folder], Some("too-short")),
        (&["--sidecar", "--data-dir", folder], Some("has a space in it, so it is not a token!!")),
        (&["--sidecar", "--data-dir", folder, "--addr", "127.0.0.1:0"], Some(TOKEN)),
        (&["--sidecar", "--data-dir", folder, "--frobnicate"], Some(TOKEN)),
        (&["--sidecar", "--data-dir", folder, "--app-origin", "null"], Some(TOKEN)),
        (&["--sidecar"], Some(TOKEN)),
    ];
    for (args, token) in cases {
        let (status, line) = run_to_end(args, token);
        assert_eq!(status.code(), Some(64), "{args:?}");
        assert_eq!(line["code"], "usage", "{args:?}");
        assert!(line["message"].as_str().is_some_and(|m| !m.is_empty()), "{args:?}");
    }
}

#[test]
fn a_port_in_use_is_reported_as_such() {
    let taken = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = taken.local_addr().unwrap().port().to_string();
    let dir = scratch("port");
    let folder = dir.to_str().unwrap();
    let (status, line) =
        run_to_end(&["--sidecar", "--data-dir", folder, "--port", &port], Some(TOKEN));
    assert_eq!(status.code(), Some(1));
    assert_eq!(line["code"], "port-unavailable");
}

// ----- library ---------------------------------------------------------------------------

#[test]
fn the_library_has_a_revision_and_a_stale_write_is_refused() {
    let sidecar = Sidecar::start(&scratch("library"));
    let notes = create(&sidecar, "Notes");

    let read = sidecar.get("/api/v1/library");
    assert_eq!(read.status, 200);
    let revision = read.json()["revision"].as_str().unwrap().to_owned();
    let quoted = format!("\"{revision}\"");
    assert_eq!(read.header("etag").as_deref(), Some(quoted.as_str()));

    let filing = json!({
        "spaces": [{ "name": "Work", "boards": [format!("{notes}.vellum")], "pinned": false }],
        "starred": [format!("{notes}.vellum")],
        "trashed": [],
    })
    .to_string();
    let json = ("Content-Type", "application/json");
    let wrote =
        sidecar.call("POST", "/api/v1/library", &[json, ("If-Match", &quoted)], filing.as_bytes());
    assert_eq!(wrote.status, 204, "{}", wrote.text());
    let fresh = wrote.header("etag").unwrap();
    assert_ne!(fresh, quoted);

    // The same write against the revision it replaced: refused, and nothing written.
    let stale = sidecar.call("POST", "/api/v1/library", &[json, ("If-Match", &quoted)], b"{}");
    assert_eq!(stale.status, 409);
    let now = sidecar.get("/api/v1/library");
    assert_eq!(now.header("etag").as_deref(), Some(fresh.as_str()));
    let now = now.json();
    let row = now["boards"].as_array().unwrap().iter().find(|b| b["id"] == notes.as_str()).unwrap();
    assert_eq!(row["starred"], true);
    assert_eq!(row["space"], "Work");

    // No If-Match is the desktop's push, written as it always was.
    assert_eq!(sidecar.post_json("/api/v1/library", r#"{"starred":[]}"#).status, 204);
}

/// "Delete permanently" is the desktop's `Library::purge`, step for step. The board's file goes
/// with the `-wal` and `-shm` beside it, and every filing entry for it goes too: starred,
/// Recently deleted, its folder. Its pictures stay, as the desktop keeps them. Only a board in
/// Recently deleted can go, and Empty takes everything that is, and nothing that is not.
#[test]
fn deleting_permanently_removes_the_board_as_the_desktop_does() {
    let dir = scratch("purge");
    let boards = dir.join("boards");
    std::fs::create_dir_all(&boards).unwrap();
    let blobs = vellum_store::BlobStore::open(dir.join("blobs")).unwrap();
    let picture = blobs.put(&solid_png(4, 4, RED)).unwrap().to_string();
    let mut board = Board::new();
    board.set_title("Gone").unwrap();
    board.add(NewItem::new(sticky_kind("zebracorn", None), Placement::new(0.0, 0.0, 199.0, 228.0))).unwrap();
    board
        .add(NewItem::new(
            ItemKind::Image { asset_id: picture.clone(), crop: None },
            Placement::new(300.0, 0.0, 100.0, 100.0),
        ))
        .unwrap();
    let mut db = BoardDb::open(boards.join("gone.vellum")).unwrap();
    db.save(&board).unwrap();
    db.close().unwrap();
    // A key of the desktop's that this server does not model, which every rewrite must keep.
    std::fs::write(boards.join("library.json"), r#"{"theme":"dark","spaces":[],"starred":[],"trashed":[]}"#)
        .unwrap();

    let sidecar = Sidecar::start(&dir);
    let keep = create(&sidecar, "Keep");
    let purge = |id: &str| sidecar.post_json(&format!("/api/v1/boards/{id}/purge"), "{}");
    // The file in the folder this sidecar serves, named the way the desktop names it.
    let file = sidecar.dir.join("boards").join("gone.vellum");
    let beside = |suffix: &str| {
        let mut path = file.as_os_str().to_owned();
        path.push(suffix);
        PathBuf::from(path)
    };
    let hits = |word: &str| sidecar.get(&format!("/api/v1/search?q={word}")).json()["results"].as_array().unwrap().len();
    assert_eq!(hits("zebracorn"), 1, "the board's words are searchable before");

    assert_eq!(purge("gone").status, 409, "a board not in Recently deleted was purged");
    assert!(file.is_file(), "a refused purge touched the file");
    // Filed three ways at once: starred, in a folder, and then deleted.
    let filed = |id: &str| format!("{id}.vellum");
    let filing = json!({
        "spaces": [{ "name": "Work", "boards": [filed("gone"), filed(&keep)], "pinned": true }],
        "starred": [filed("gone"), filed(&keep)],
        "trashed": [{ "path": filed("gone"), "at": 1_700_000_000_u64 }],
    });
    assert_eq!(sidecar.post_json("/api/v1/library", &filing.to_string()).status, 204);

    let purged = purge("gone");
    assert_eq!(purged.status, 200, "{}", purged.text());
    for path in [file.clone(), beside("-wal"), beside("-shm")] {
        assert!(!path.exists(), "{} is still there", path.display());
    }
    let library = purged.json();
    assert!(library["boards"].as_array().unwrap().iter().all(|b| b["id"] != "gone"));
    let row = library["boards"].as_array().unwrap().iter().find(|b| b["id"] == keep.as_str()).unwrap();
    assert_eq!((row["starred"].as_bool(), row["space"].as_str()), (Some(true), Some("Work")), "{row}");
    let on_disk = std::fs::read_to_string(boards.join("library.json")).unwrap();
    assert!(!on_disk.contains("gone.vellum"), "the filing still names the deleted board: {on_disk}");
    assert!(on_disk.contains(&filed(&keep)) && on_disk.contains("\"theme\""), "{on_disk}");
    assert_eq!(listed(&sidecar), vec![keep.clone()]);
    assert_eq!(sidecar.get("/api/v1/boards/gone/snapshot").status, 404);
    assert_eq!(purge("gone").status, 404);
    assert_eq!(hits("zebracorn"), 0, "search still finds the deleted board");
    // Its pictures stay, as the desktop's do.
    assert_eq!(sidecar.get(&format!("/api/v1/blobs/{picture}")).body, solid_png(4, 4, RED));
    // Nothing is hidden any more, so the name is free again and a board made under it is an
    // ordinary, empty board.
    assert!(!boards.join("purged.log").exists());
    let again = create(&sidecar, "Gone");
    assert_eq!(again, "gone");
    assert!(listed(&sidecar).contains(&again));
    assert_eq!(snapshot(&sidecar, &again).item_count(), 0);

    // Empty: every board in Recently deleted goes, and only those.
    let other = create(&sidecar, "Other");
    let third = create(&sidecar, "Third");
    trash(&sidecar, &[&other, &third]);
    let emptied = sidecar.post_json("/api/v1/library/empty-trash", "{}");
    assert_eq!(emptied.status, 200, "{}", emptied.text());
    for id in [&other, &third] {
        assert!(!boards.join(filed(id)).exists(), "{id} is still there");
    }
    let mut left = listed(&sidecar);
    left.sort();
    let mut expected = vec![keep.clone(), again];
    expected.sort();
    assert_eq!(left, expected);
    assert!(boards.join(filed(&keep)).is_file());
}

/// What an older velmd did instead: it hid a board deleted permanently and kept its file,
/// naming it in `purged.log`. A board hidden that way stays hidden, with its file: a person
/// deleted it, and nothing can reach it to delete it again. The log is never written again.
#[test]
fn a_board_an_older_velmd_hid_stays_hidden_with_its_file() {
    let dir = scratch("purge-old");
    let boards = dir.join("boards");
    std::fs::create_dir_all(&boards).unwrap();
    for (id, title) in [("hidden", "Hidden"), ("shown", "Shown")] {
        let mut board = Board::new();
        board.set_title(title).unwrap();
        let mut db = BoardDb::open(boards.join(format!("{id}.vellum"))).unwrap();
        db.save(&board).unwrap();
        db.close().unwrap();
    }
    std::fs::write(boards.join("purged.log"), "hidden\n").unwrap();

    let sidecar = Sidecar::start(&dir);
    assert_eq!(listed(&sidecar), vec!["shown".to_owned()]);
    assert_eq!(sidecar.get("/api/v1/boards/hidden/snapshot").status, 404);
    trash(&sidecar, &["hidden", "shown"]);
    assert_eq!(sidecar.post_json("/api/v1/boards/hidden/purge", "{}").status, 404);
    assert_eq!(sidecar.post_json("/api/v1/library/empty-trash", "{}").status, 200);
    assert!(listed(&sidecar).is_empty());
    assert!(!boards.join("shown.vellum").exists());
    assert!(boards.join("hidden.vellum").is_file(), "a board an older build hid was removed");
    assert_eq!(std::fs::read_to_string(boards.join("purged.log")).unwrap(), "hidden\n");
}

#[test]
fn a_duplicate_is_a_whole_new_board_called_a_copy() {
    let sidecar = Sidecar::start(&scratch("duplicate"));
    let id = create(&sidecar, "Plans");
    add_sticky(&sidecar, &id, "a sticky");
    let made = sidecar.post_json(&format!("/api/v1/boards/{id}/duplicate"), "{}");
    assert_eq!(made.status, 200, "{}", made.text());
    let made = made.json();
    assert_eq!(made["title"], "Plans copy");
    let copy = made["id"].as_str().unwrap();
    assert_ne!(copy, id);
    let board = snapshot(&sidecar, copy);
    assert_eq!(board.item_count(), 1);
    assert_eq!(board.title(), "Plans copy");
    assert_eq!(snapshot(&sidecar, &id).title(), "Plans", "the original changed");
    assert_eq!(sidecar.post_json("/api/v1/boards/no-such-board/duplicate", "{}").status, 404);
}

// ----- the filing, written by the desktop and by a tab --------------------------------------

/// What a tab's library does to file a board (`web/boards.js` `editFiling`): read the library,
/// rebuild the filing from its rows, change it, and write it whole with `If-Match`. Answers the
/// write's status.
fn tab_files(sidecar: &Sidecar, change: impl FnOnce(&mut Value)) -> u16 {
    let library = sidecar.get("/api/v1/library");
    assert_eq!(library.status, 200, "{}", library.text());
    let library = library.json();
    let rows = library["boards"].as_array().unwrap();
    let filed = |id: &Value| json!(format!("{}.vellum", id.as_str().unwrap()));
    let spaces: Vec<Value> = library["spaces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|space| {
            let boards: Vec<Value> =
                rows.iter().filter(|row| row["space"] == space["name"]).map(|row| filed(&row["id"])).collect();
            json!({ "name": space["name"], "pinned": space["pinned"], "boards": boards })
        })
        .collect();
    let starred: Vec<Value> = rows.iter().filter(|row| row["starred"] == true).map(|row| filed(&row["id"])).collect();
    let trashed: Vec<Value> = rows
        .iter()
        .filter(|row| row["trashed"].is_u64())
        .map(|row| json!({ "path": filed(&row["id"]), "at": row["trashed"] }))
        .collect();
    let mut filing = json!({ "spaces": spaces, "starred": starred, "trashed": trashed });
    change(&mut filing);
    let revision = format!("\"{}\"", library["revision"].as_str().unwrap());
    let headers = [("Content-Type", "application/json"), ("If-Match", revision.as_str())];
    sidecar.call("POST", "/api/v1/library", &headers, filing.to_string().as_bytes()).status
}

/// The server's filing, as the rows a tab draws: each board's folder, star and delete time.
fn filed_rows(sidecar: &Sidecar) -> std::collections::BTreeMap<String, (Value, bool, Value)> {
    let library = sidecar.get("/api/v1/library").json();
    library["boards"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            let id = row["id"].as_str().unwrap().to_owned();
            (id, (row["space"].clone(), row["starred"] == true, row["trashed"].clone()))
        })
        .collect()
}

/// The manager's decision 2, with both writers on a real velmd: the desktop's filing rounds
/// (`vellum_app::push`) and a tab's `If-Match` writes, interleaved. Each changes something the
/// other did not, and after the next round both changes are on both sides. A desktop write
/// that a tab write overtook is refused (409) with nothing written, and the round after it
/// merges. Nothing either writer did is undone.
// The desktop's side is `vellum-app`, a dev-dependency only where the desktop app builds (see
// `Cargo.toml`).
#[cfg(any(target_os = "macos", target_os = "windows"))]
#[test]
fn the_desktop_and_a_tab_file_boards_without_undoing_each_other() {
    use vellum_app::library::Library;
    use vellum_app::push::{RemoteIds, merge_with_server, server_filing, sync_filing_now, FilingBases, filing_body};

    let sidecar = Sidecar::start(&scratch("filing-both"));
    let server = format!("http://127.0.0.1:{}/", sidecar.port);
    let credential = vellum_app::sync::Credential::Bearer(TOKEN.to_owned());
    let (bmw, audi, dune, tab_made) =
        (create(&sidecar, "BMW"), create(&sidecar, "Audi"), create(&sidecar, "Dune"), create(&sidecar, "Tab made"));

    // The desktop: its own copies of three of them, as a push run leaves them, and one board
    // it has never sent.
    let desk = scratch("filing-both-desk");
    let mut library = Library::open(&desk);
    let mut ids = RemoteIds::open(&desk);
    let mut here = std::collections::BTreeMap::new();
    for (title, id) in [("BMW", &bmw), ("Audi", &audi), ("Dune", &dune)] {
        let path = library.create(title).unwrap();
        ids.record(&path, &server, id);
        here.insert(id.clone(), path);
    }
    let unsent = library.create("Never sent").unwrap();
    library.create_space("Cars");
    for board in [&here[&bmw], &here[&audi], &unsent] {
        library.move_to_space(board, Some("Cars"));
    }
    library.set_starred(&here[&bmw], true);

    // First round: the server learns the Mac's filing, and never the unsent board.
    sync_filing_now(&mut library, &server, &credential).unwrap();
    let rows = filed_rows(&sidecar);
    assert_eq!(rows[&bmw], (json!("Cars"), true, Value::Null));
    assert_eq!(rows[&audi], (json!("Cars"), false, Value::Null));
    assert_eq!(rows.len(), 4, "the unsent board reached the server: {rows:?}");
    let library_json = std::fs::read_to_string(sidecar.dir.join("boards").join("library.json")).unwrap();
    assert!(!library_json.contains(desk.to_str().unwrap()), "a desktop path reached the server");

    // The tab: pins Cars, deletes `audi`, and files its own board with `dune` in a new folder.
    let status = tab_files(&sidecar, |filing| {
        filing["spaces"][0]["pinned"] = json!(true);
        filing["spaces"].as_array_mut().unwrap().push(json!({
            "name": "Tab", "pinned": false,
            "boards": [format!("{tab_made}.vellum"), format!("{dune}.vellum")],
        }));
        filing["trashed"].as_array_mut().unwrap().push(json!({ "path": format!("{audi}.vellum"), "at": 1_700_000_000_u64 }));
    });
    assert_eq!(status, 204);
    // The desktop, meanwhile: unstars `bmw`, stars `dune`, makes a folder.
    library.set_starred(&here[&bmw], false);
    library.set_starred(&here[&dune], true);
    assert!(library.create_space("Mac"));

    // Second round: both.
    assert!(sync_filing_now(&mut library, &server, &credential).unwrap(), "the tab's changes did not reach the Mac");
    let rows = filed_rows(&sidecar);
    assert_eq!(rows[&bmw], (json!("Cars"), false, Value::Null), "the Mac's unstar was lost");
    assert_eq!(rows[&audi], (json!("Cars"), false, json!(1_700_000_000_u64)), "the tab's delete was undone");
    assert_eq!(rows[&dune], (json!("Tab"), true, Value::Null));
    assert_eq!(rows[&tab_made], (json!("Tab"), false, Value::Null), "the tab's own board lost its folder");
    let spaces = sidecar.get("/api/v1/library").json()["spaces"].clone();
    let pins: std::collections::BTreeMap<String, bool> = spaces
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["name"].as_str().unwrap().to_owned(), s["pinned"] == true))
        .collect();
    let expected = [("Cars", true), ("Mac", false), ("Tab", false)].map(|(name, pinned)| (name.to_owned(), pinned));
    assert_eq!(pins, std::collections::BTreeMap::from(expected));
    // And on the Mac: the pin, the delete and the tab's folder, with the unsent board untouched.
    assert!(library.is_trashed(&here[&audi]));
    let mac = library.filing_by_path();
    let folder_of = |name: &str| mac.folders.iter().find(|f| f.name == name).unwrap().clone();
    assert!(folder_of("Cars").pinned);
    assert_eq!(folder_of("Tab").boards, vec![here[&dune].clone()]);
    assert!(folder_of("Cars").boards.contains(&unsent));

    // A desktop write that a tab write overtakes: read, the tab writes, then the desktop's
    // write against what it read. Refused, and nothing written.
    library.set_starred(&here[&audi], true);
    let read = sidecar.get("/api/v1/library");
    let theirs = server_filing(&read.text()).unwrap();
    assert_eq!(tab_files(&sidecar, |filing| filing["starred"].as_array_mut().unwrap().push(json!(format!("{tab_made}.vellum")))), 204);
    let merged = merge_with_server(&library, &RemoteIds::open(&desk), &server, &theirs, &FilingBases::open(&desk).base_for(&server));
    assert!(merged.send);
    let stale = format!("\"{}\"", theirs.revision.clone().unwrap());
    let headers = [("Content-Type", "application/json"), ("If-Match", stale.as_str())];
    let refused = sidecar.call("POST", "/api/v1/library", &headers, &filing_body(&merged.remote));
    assert_eq!(refused.status, 409);
    assert!(filed_rows(&sidecar)[&tab_made].1, "the refused write undid the tab's star");
    // The next round merges both stars.
    sync_filing_now(&mut library, &server, &credential).unwrap();
    let rows = filed_rows(&sidecar);
    assert!(rows[&audi].1 && rows[&tab_made].1, "{rows:?}");

    // A round with nothing new on either side writes nothing.
    let before = sidecar.get("/api/v1/library").header("etag");
    assert!(!sync_filing_now(&mut library, &server, &credential).unwrap());
    assert_eq!(sidecar.get("/api/v1/library").header("etag"), before, "an idle round wrote");
}

/// A desktop from before the filing sync pushes without `If-Match` and without reading. Its
/// push is merged, not written over what a tab did since its last one.
#[test]
fn an_older_desktops_push_keeps_what_a_tab_filed() {
    let sidecar = Sidecar::start(&scratch("filing-old-push"));
    let (bmw, audi, mine) = (create(&sidecar, "BMW"), create(&sidecar, "Audi"), create(&sidecar, "Mine"));
    let filed = |id: &str| format!("{id}.vellum");
    let push = |filing: Value| {
        let wrote = sidecar.post_json("/api/v1/library", &filing.to_string());
        assert_eq!(wrote.status, 204, "{}", wrote.text());
    };
    push(json!({ "spaces": [{ "name": "Cars", "boards": [filed(&bmw), filed(&audi)], "pinned": false }], "starred": [filed(&bmw)], "trashed": [] }));
    // The tab files its own board in a folder of its own and deletes `audi`.
    assert_eq!(
        tab_files(&sidecar, |filing| {
            filing["spaces"].as_array_mut().unwrap().push(json!({ "name": "Tab", "pinned": true, "boards": [filed(&mine)] }));
            filing["trashed"].as_array_mut().unwrap().push(json!({ "path": filed(&audi), "at": 1_700_000_000_u64 }));
        }),
        204
    );
    // The old desktop, which saw none of it, unstars `bmw` and pushes everything it has.
    push(json!({ "spaces": [{ "name": "Cars", "boards": [filed(&bmw), filed(&audi)], "pinned": false }], "starred": [], "trashed": [] }));
    let rows = filed_rows(&sidecar);
    assert_eq!(rows[&bmw], (json!("Cars"), false, Value::Null), "the push's unstar was lost");
    assert_eq!(rows[&audi].2, json!(1_700_000_000_u64), "the push undid the tab's delete");
    assert_eq!(rows[&mine].0, json!("Tab"), "the push undid the tab's folder");
    // The base a GET never shows.
    assert!(!sidecar.get("/api/v1/library").text().contains("last_push"));
}

// ----- history ---------------------------------------------------------------------------

#[test]
fn restore_points_are_listed_kept_and_read_back() {
    let sidecar = Sidecar::start(&scratch("history"));
    let id = create(&sidecar, "Ledger");
    add_sticky(&sidecar, &id, "first");

    let list = sidecar.get(&format!("/api/v1/boards/{id}/history"));
    assert_eq!(list.status, 200);
    let points = list.json()["points"].as_array().unwrap().clone();
    // The state before the first change from the web, kept for good; and the change itself,
    // on the desktop's automatic schedule.
    assert!(points.iter().any(|p| p["automatic"] == false && p["label"].is_string()), "{points:?}");
    assert!(points.iter().any(|p| p["automatic"] == true), "{points:?}");

    let kept =
        sidecar.post_json(&format!("/api/v1/boards/{id}/history"), r#"{"label":"Before review"}"#);
    assert_eq!(kept.status, 200, "{}", kept.text());
    let kept = kept.json();
    assert_eq!(kept["label"], "Before review");
    let point = kept["id"].as_i64().unwrap();
    let after = sidecar.get(&format!("/api/v1/boards/{id}/history")).json();
    let listed_point =
        after["points"].as_array().unwrap().iter().find(|p| p["id"] == point).unwrap().clone();
    assert_eq!(listed_point["automatic"], false, "a kept point can still be pruned");

    let bytes = sidecar.get(&format!("/api/v1/boards/{id}/history/{point}"));
    assert_eq!(bytes.status, 200);
    assert_eq!(Board::from_bytes(&bytes.body).unwrap().item_count(), 1);

    assert_eq!(sidecar.get(&format!("/api/v1/boards/{id}/history/999999")).status, 404);
    assert_eq!(sidecar.get(&format!("/api/v1/boards/{id}/history/x")).status, 400);
    let empty = sidecar.post_json(&format!("/api/v1/boards/{id}/history"), r#"{"label":" "}"#);
    assert_eq!(empty.status, 400);
}

// ----- search ----------------------------------------------------------------------------

#[test]
fn search_finds_words_inside_boards_and_leaves_trashed_ones_out() {
    let sidecar = Sidecar::start(&scratch("search"));
    let garage = create(&sidecar, "Garage");
    add_sticky(&sidecar, &garage, "torque wrench");
    let kitchen = create(&sidecar, "Kitchen");
    add_sticky(&sidecar, &kitchen, "coffee grinder");

    let found = sidecar.get("/api/v1/search?q=torque");
    assert_eq!(found.status, 200);
    let found = found.json();
    let results = found["results"].as_array().unwrap();
    assert_eq!(results.len(), 1, "{found}");
    assert_eq!(results[0]["board"], garage.as_str());
    assert_eq!(results[0]["title"], "Garage");
    assert_eq!(results[0]["kind"], "sticky");
    assert_eq!(results[0]["where"], "Sticky note");
    assert!(results[0]["item"].as_str().unwrap().contains('@'));
    assert_eq!(found["searched"], 2);
    assert_eq!(found["partial"], false);

    // Both encoders a page might use for a space.
    for query in ["coffee+grinder", "coffee%20grinder"] {
        let both = sidecar.get(&format!("/api/v1/search?q={query}")).json();
        assert_eq!(both["results"][0]["board"], kitchen.as_str(), "{query}");
    }
    // Nothing exact, so the forgiving pass answers a typo.
    let typo = sidecar.get("/api/v1/search?q=torqe").json();
    assert_eq!(typo["results"][0]["board"], garage.as_str(), "{typo}");

    // An edit is seen by the next search: the cached index follows the board.
    add_sticky(&sidecar, &kitchen, "torque settings");
    let again = sidecar.get("/api/v1/search?q=torque").json();
    assert_eq!(again["results"].as_array().unwrap().len(), 2, "{again}");

    trash(&sidecar, &[&garage]);
    let after = sidecar.get("/api/v1/search?q=wrench").json();
    assert!(after["results"].as_array().unwrap().is_empty(), "{after}");

    assert_eq!(sidecar.get("/api/v1/search?q=x&limit=0").status, 400);
    assert_eq!(sidecar.get("/api/v1/search?q=").json()["results"], json!([]));
}

// ----- Miro: backups, import, convert, peek ----------------------------------------------

const PIXELS: &[u8] = b"\x89PNG\r\n\x1a\nsidecar test pixels";
const RESOURCE: &str = "3458764500000000003";
/// The public form of the backup's internal id, -1234567890123456789.
const BOARD_API_ID: &str = "7t3vC4IWfus=";

/// A `.rtb`-shaped backup: `board.json`, `resources.json` and one picture.
fn backup() -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options: zip::write::FileOptions<'_, ()> = Default::default();
    zip.start_file("board.json", options).unwrap();
    zip.write_all(br#"{"id":-1234567890123456789,"name":"Reference Board"}"#).unwrap();
    zip.start_file("resources.json", options).unwrap();
    let manifest = format!(
        r#"{{"resources":[{{"id":{RESOURCE},"name":"diagram.png","extension":"png","infected":false}}]}}"#
    );
    zip.write_all(manifest.as_bytes()).unwrap();
    zip.start_file(format!("{RESOURCE}.png"), options).unwrap();
    zip.write_all(PIXELS).unwrap();
    zip.finish().unwrap().into_inner()
}

/// A Miro clipboard payload holding one picture, copied from the backed-up board.
fn clipboard() -> String {
    let image = json!({
        "id": 0,
        "type": 14,
        "widgetData": { "type": "image", "json": {
            "_position": { "offsetPx": { "x": 0.0, "y": 0.0 }, "schema": "canvasOffsetPx" },
            "crop": { "x": 0, "y": 0, "width": 1920, "height": 1080, "shape": "custom" },
            "resource": { "id": RESOURCE, "name": "diagram.png", "width": 1920, "height": 1080 }
        }}
    });
    let payload = json!({ "boardId": BOARD_API_ID, "version": 2, "data": { "objects": [image] } })
        .to_string();
    let shifted: Vec<u8> = payload.bytes().map(|b| b.wrapping_sub(197)).collect();
    format!(
        "<span data-meta=\"&lt;--(miro-data-v1){}(/miro-data-v1)--&gt;\"></span>",
        base64::engine::general_purpose::STANDARD.encode(&shifted)
    )
}

#[test]
fn a_miro_backup_names_a_paste_and_supplies_its_pictures() {
    let sidecar = Sidecar::start(&scratch("miro"));
    let bytes = "application/octet-stream";

    assert_eq!(sidecar.post_bytes("/api/v1/archives", bytes, b"not a zip at all").status, 400);
    assert_eq!(sidecar.post_bytes("/api/v1/archives", "application/json", b"{}").status, 415);

    let rtb = backup();
    let uploaded = sidecar.post_bytes("/api/v1/archives", bytes, &rtb);
    assert_eq!(uploaded.status, 200, "{}", uploaded.text());
    let uploaded = uploaded.json();
    assert_eq!(uploaded["boards"], json!([{ "name": "Reference Board", "id": BOARD_API_ID }]));
    assert_eq!(uploaded["bytes"], rtb.len());
    // Content-addressed: the same backup again is the same archive, listed once.
    assert_eq!(sidecar.post_bytes("/api/v1/archives", bytes, &rtb).json()["id"], uploaded["id"]);
    let held = sidecar.get("/api/v1/archives").json();
    assert_eq!(held["archives"].as_array().unwrap().len(), 1, "{held}");

    let payload = clipboard();
    let html = "text/html";
    let peek = sidecar.post_bytes("/api/v1/import/peek", html, payload.as_bytes());
    assert_eq!(peek.status, 200, "{}", peek.text());
    assert_eq!(
        peek.json(),
        json!({ "miro": true, "board_id": BOARD_API_ID, "name": "Reference Board", "widgets": 1 })
    );
    let not_miro = sidecar.post_bytes("/api/v1/import/peek", html, b"<p>hello</p>");
    assert_eq!(not_miro.json(), json!({ "miro": false }));

    // An import finds the picture in the backup.
    let before = listed(&sidecar).len();
    let imported = sidecar.post_bytes("/api/v1/import?title=From%20Miro", html, payload.as_bytes());
    assert_eq!(imported.status, 200, "{}", imported.text());
    let imported = imported.json();
    assert_eq!(imported["title"], "From Miro");
    assert_eq!(imported["archive_matched"], true);
    assert_eq!(imported["assets_recovered"], 1);
    assert_eq!(imported["missing_assets"], 0);
    let board = snapshot(&sidecar, imported["id"].as_str().unwrap());
    let picture = board
        .items()
        .unwrap()
        .into_iter()
        .find_map(|item| match item.kind {
            ItemKind::Image { asset_id, .. } => Some(asset_id),
            _ => None,
        })
        .expect("the import made a picture");
    assert_eq!(sidecar.get(&format!("/api/v1/blobs/{picture}")).body, PIXELS);
    assert_eq!(listed(&sidecar).len(), before + 1);

    // Convert: the same import as snapshot bytes, its summary in a header, and no new board.
    let converted = sidecar.post_bytes("/api/v1/import/convert", html, payload.as_bytes());
    assert_eq!(converted.status, 200, "{}", converted.text());
    let summary: Value = serde_json::from_str(&converted.header("x-velm-import").unwrap()).unwrap();
    assert_eq!(summary["items"], 1);
    assert_eq!(summary["missing_assets"], 0);
    assert_eq!(summary["archive_matched"], true);
    assert_eq!(summary["source_board_id"], BOARD_API_ID);
    assert_eq!(Board::from_bytes(&converted.body).unwrap().item_count(), 1);
    assert_eq!(listed(&sidecar).len(), before + 1, "convert made a board");
    let refused = sidecar.post_bytes("/api/v1/import/convert", html, b"<p>hello</p>");
    assert_eq!(refused.status, 400);
}

// ----- link cards ------------------------------------------------------------------------

const PREVIEW: &[u8] = b"\x89PNG\r\n\x1a\nthe page's preview image";
const ICON: &[u8] = b"\x89PNG\r\n\x1a\nthe site's icon";

/// A web site on loopback: one article, its pictures, and a page that answers slowly.
struct Site {
    port: u16,
    /// A message each time velmd asks for `/slow`.
    asked: Receiver<()>,
    /// Every connection anything has opened to this site.
    connections: Arc<AtomicUsize>,
}

impl Site {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tell, asked): (Sender<()>, Receiver<()>) = mpsc::channel();
        let connections = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&connections);
        thread::spawn(move || {
            for stream in listener.incoming() {
                counted.fetch_add(1, Ordering::SeqCst);
                let Ok(stream) = stream else { continue };
                let tell = tell.clone();
                thread::spawn(move || answer(stream, &tell));
            }
        });
        Self { port, asked, connections }
    }

    fn connections(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }
}

fn answer(mut stream: TcpStream, tell: &Sender<()>) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut first = String::new();
    if reader.read_line(&mut first).is_err() {
        return;
    }
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
            break;
        }
    }
    let path = first.split(' ').nth(1).unwrap_or("/").to_owned();
    // Absolute picture addresses on `/article`, as OpenGraph asks for; relative ones on the page
    // `/moved` redirects to, which resolve on this server's own scheme and port.
    let site = format!("http://127.0.0.1:{}", stream.local_addr().unwrap().port());
    let page = |title: &str| {
        format!(
            "<!doctype html><html><head><title>{title}</title>\
             <meta property=\"og:title\" content=\"{title}\">\
             <meta property=\"og:description\" content=\"What the page says about itself\">\
             <meta property=\"og:image\" content=\"{site}/preview.png\">\
             <link rel=\"icon\" href=\"{site}/icon.png\"></head><body>text</body></html>"
        )
        .into_bytes()
    };
    let mut location = String::new();
    let (status, kind, body) = match path.as_str() {
        "/article" => ("200 OK", "text/html; charset=utf-8", page("A test article")),
        "/moved" => {
            location = "Location: /blog/post/\r\n".to_owned();
            ("301 Moved Permanently", "text/plain", Vec::new())
        }
        // No `<link rel="icon">`, so the icon is the site's `/favicon.ico`.
        "/blog/post/" => (
            "200 OK",
            "text/html; charset=utf-8",
            b"<!doctype html><html><head><title>Landed</title>\
              <meta property=\"og:image\" content=\"cover.png\"></head><body>text</body></html>"
                .to_vec(),
        ),
        "/blog/post/cover.png" => ("200 OK", "image/png", PREVIEW.to_vec()),
        "/favicon.ico" => ("200 OK", "image/png", ICON.to_vec()),
        "/slow" => {
            let _ = tell.send(());
            thread::sleep(Duration::from_millis(1500));
            ("200 OK", "text/html; charset=utf-8", page("Slow page"))
        }
        "/preview.png" => ("200 OK", "image/png", PREVIEW.to_vec()),
        "/icon.png" => ("200 OK", "image/png", ICON.to_vec()),
        _ => ("404 Not Found", "text/plain", b"no".to_vec()),
    };
    let head = format!(
        "HTTP/1.1 {status}\r\n{location}Content-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&body);
}

#[test]
fn a_link_card_is_filled_from_the_page_and_its_pictures_are_stored() {
    let site = Site::start();
    let sidecar = Sidecar::start(&scratch("links"));
    let url = format!("http://127.0.0.1:{}/article", site.port);

    let card = sidecar.get(&format!("/api/v1/link-preview?url={}&image=1", encoded(&url)));
    assert_eq!(card.status, 200, "{}", card.text());
    let card = card.json();
    assert_eq!(card["url"], url.as_str());
    assert_eq!(card["title"], "A test article");
    assert_eq!(card["description"], "What the page says about itself");
    let thumbnail = card["thumbnail"]
        .as_str()
        .unwrap_or_else(|| panic!("no preview image: {card}\n{}", sidecar.running.log()));
    assert_eq!(sidecar.get(&format!("/api/v1/blobs/{thumbnail}")).body, PREVIEW);
    let favicon = card["favicon"]
        .as_str()
        .unwrap_or_else(|| panic!("no icon: {card}\n{}", sidecar.running.log()));
    assert_eq!(sidecar.get(&format!("/api/v1/blobs/{favicon}")).body, ICON);

    // The preview image is the big request, made only when the card will draw it.
    let lean = sidecar.get(&format!("/api/v1/link-preview?url={}", encoded(&url))).json();
    assert!(lean["thumbnail"].is_null());
    assert_eq!(lean["favicon"], favicon);

    // Relative addresses on a page that redirected: its pictures are where it landed, on its
    // own scheme and port. They used to be asked for at `https://127.0.0.1/…`.
    let moved = format!("http://127.0.0.1:{}/moved", site.port);
    let card = sidecar.get(&format!("/api/v1/link-preview?url={}&image=1", encoded(&moved))).json();
    assert_eq!(card["url"], moved.as_str());
    assert_eq!(card["title"], "Landed");
    let thumbnail = card["thumbnail"]
        .as_str()
        .unwrap_or_else(|| panic!("no relative preview image: {card}\n{}", sidecar.running.log()));
    assert_eq!(sidecar.get(&format!("/api/v1/blobs/{thumbnail}")).body, PREVIEW);
    let icon = card["favicon"]
        .as_str()
        .unwrap_or_else(|| panic!("no fallback icon: {card}\n{}", sidecar.running.log()));
    assert_eq!(sidecar.get(&format!("/api/v1/blobs/{icon}")).body, ICON);

    // A page that is not there still answers, as the offline card.
    let missing = format!("http://127.0.0.1:{}/gone", site.port);
    let offline = sidecar.get(&format!("/api/v1/link-preview?url={}", encoded(&missing)));
    assert_eq!(offline.status, 200);
    assert!(offline.json()["title"].is_null());

    assert_eq!(sidecar.get("/api/v1/link-preview").status, 400);
    let file = encoded("file:///etc/passwd");
    assert_eq!(sidecar.get(&format!("/api/v1/link-preview?url={file}")).status, 400);
}

/// "Fetch link previews" off: the card is made from the address alone, and nothing is asked
/// of the page's site — not the page, not a picture. Back on, the next card is fetched again.
#[test]
fn with_link_previews_off_a_card_is_made_without_the_network() {
    let site = Site::start();
    let sidecar = Sidecar::start(&scratch("links-off"));
    let url = format!("http://127.0.0.1:{}/article", site.port);
    let card = |url: &str| sidecar.get(&format!("/api/v1/link-preview?url={}&image=1", encoded(url)));
    let set = |body: &str, if_match: Option<&str>| {
        let mut headers = vec![("Content-Type", "application/json")];
        if let Some(revision) = if_match {
            headers.push(("If-Match", revision));
        }
        sidecar.call("POST", "/api/v1/preferences", &headers, body.as_bytes())
    };

    // The desktop's defaults until the file says otherwise.
    let preferences = sidecar.get("/api/v1/preferences");
    assert_eq!(preferences.status, 200, "{}", preferences.text());
    let answer = preferences.json();
    assert_eq!(answer["link_previews"], true);
    assert_eq!(answer["align_objects"], true);
    assert_eq!(answer["snap_to_grid"], false);
    assert_eq!(answer["minimap"], false);
    assert_eq!(preferences.header("etag"), Some(format!("\"{}\"", answer["revision"].as_str().unwrap())));

    let off = set(r#"{"link_previews":false}"#, None);
    assert_eq!(off.status, 200, "{}", off.text());
    assert_eq!(off.json()["link_previews"], false);
    // The library's revision moved with it.
    let library = sidecar.get("/api/v1/library");
    assert_eq!(library.header("etag"), off.header("etag"));

    let before = site.connections();
    let answer = card(&url);
    assert_eq!(answer.status, 200, "{}", answer.text());
    let answer = answer.json();
    assert_eq!(answer["url"], url.as_str());
    assert!(answer["title"].is_null() && answer["description"].is_null(), "{answer}");
    assert!(answer["thumbnail"].is_null() && answer["favicon"].is_null(), "{answer}");
    // The site's name from the address alone: its host and port (QA-7), not "0".
    assert_eq!(answer["provider"], format!("127.0.0.1:{}", site.port));
    assert_eq!(site.connections(), before, "velmd reached the site with previews off");

    // Kept in the server's own `library.json`, under the desktop's key, beside the rest.
    let file = sidecar.dir.join("boards").join("library.json");
    let kept = || -> Value { serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap() };
    assert_eq!(kept()["link_previews"], false);

    // A stale revision is refused; the current one is not.
    let stale = set(r#"{"link_previews":true}"#, Some("\"0000\""));
    assert_eq!(stale.status, 409, "{}", stale.text());
    let current = library.header("etag").unwrap();
    let on = set(r#"{"link_previews":true,"snap_to_grid":true,"minimap":true}"#, Some(&current));
    assert_eq!(on.status, 200, "{}", on.text());
    let answer = on.json();
    assert_eq!((answer["link_previews"].clone(), answer["snap_to_grid"].clone()), (json!(true), json!(true)));
    assert_eq!(answer["minimap"], true);
    let fetched = card(&url).json();
    assert_eq!(fetched["title"], "A test article", "{fetched}");
    assert!(site.connections() > before);

    // `null` is the desktop's default again; the key leaves the file.
    let reset = set(r#"{"link_previews":null,"minimap":null}"#, None);
    assert_eq!(reset.json()["link_previews"], true);
    assert_eq!(reset.json()["minimap"], false);
    assert!(kept().get("link_previews").is_none() && kept().get("minimap").is_none(), "{}", kept());
    assert_eq!(kept()["snap_to_grid"], true, "a switch nobody named was changed");

    // Nothing else is a preference, and a preference is a bool.
    for body in [r#"{"link_previews":"no"}"#, r#"{"theme":"dark"}"#, "[]", "not json"] {
        let refused = set(body, None);
        assert_eq!(refused.status, 400, "{body}: {}", refused.text());
    }
    let form = sidecar.post_bytes("/api/v1/preferences", "text/plain", b"{}");
    assert_eq!(form.status, 415, "a form must not be able to change a preference");
    let no_token = request(sidecar.port, "GET", "/api/v1/preferences", &[], b"");
    assert_eq!(no_token.status, 401);
}

/// A board's start view, kept as the desktop keeps it: `start_views` in `library.json`.
#[test]
fn a_board_keeps_its_start_view_in_the_library() {
    let sidecar = Sidecar::start(&scratch("start-view"));
    let id = create(&sidecar, "Trip plan");
    let path = format!("/api/v1/boards/{}/start-view", encoded(&id));
    // The numbers, as numbers: JSON writes `-40.0` as `-40`, and both are the same camera.
    let camera = |value: &Value| -> Option<Vec<f64>> {
        value["camera"].as_array().map(|parts| parts.iter().map(|n| n.as_f64().unwrap()).collect())
    };
    assert_eq!(sidecar.get(&path).json(), json!({ "camera": null }));

    let set = sidecar.post_json(&path, r#"{"camera":[120.5,-40,0.75]}"#);
    assert_eq!(set.status, 200, "{}", set.text());
    assert_eq!(camera(&set.json()), Some(vec![120.5, -40.0, 0.75]));
    assert_eq!(camera(&sidecar.get(&path).json()), Some(vec![120.5, -40.0, 0.75]));
    let file = sidecar.dir.join("boards").join("library.json");
    let kept = || -> Value { serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap() };
    let views = kept()["start_views"].clone();
    assert_eq!(views.as_array().map(Vec::len), Some(1), "{views}");
    assert_eq!(views[0]["board"], format!("{id}.vellum"), "not the desktop's shape: {views}");
    assert_eq!(camera(&views[0]), Some(vec![120.5, -40.0, 0.75]));

    // A second one replaces the first; null takes it away.
    assert_eq!(camera(&sidecar.post_json(&path, r#"{"camera":[1,2,3]}"#).json()), Some(vec![1.0, 2.0, 3.0]));
    assert_eq!(kept()["start_views"].as_array().map(Vec::len), Some(1));
    assert_eq!(sidecar.post_json(&path, r#"{"camera":null}"#).json(), json!({ "camera": null }));
    assert_eq!(kept()["start_views"], json!([]));

    for body in [r#"{"camera":[1,2,0]}"#, r#"{"camera":[1,2]}"#, r#"{"camera":"x"}"#, r#"{"camera":[1,2,3],"x":1}"#, "{}"] {
        assert_eq!(sidecar.post_json(&path, body).status, 400, "{body}");
    }
    assert_eq!(sidecar.get("/api/v1/boards/nothing-here/start-view").status, 404);
    assert_eq!(sidecar.post_json("/api/v1/boards/nothing-here/start-view", r#"{"camera":[0,0,1]}"#).status, 404);
}

// ----- the machine's fonts, for a tab ------------------------------------------------------

/// QA-4: a tab is told which of the machine's faces draw the characters it lacks, and fetches
/// each one: a single face, that its own engine loads and that then maps those characters.
///
/// Every answer is checked against the desktop's own engine on this machine, so the test holds
/// wherever it runs: a machine with no face for a script lists none.
#[test]
fn a_tab_is_sent_the_faces_its_board_needs() {
    let sidecar = Sidecar::start(&scratch("fonts"));
    let mut desktop = vellum_text::TextEngine::new().unwrap();
    let listed = |chars: &str, bold: bool| {
        let path = format!("/api/v1/fonts?chars={}&bold={}", encoded(chars), u8::from(bold));
        let answer = sidecar.get(&path);
        assert_eq!(answer.status, 200, "{chars}: {}", answer.text());
        answer.json()["faces"].as_array().unwrap().clone()
    };

    for (chars, bold) in [("שלום", false), ("こんにちは", false), ("مرحبا", true), ("😀", false)] {
        let faces = listed(chars, bold);
        let expected = desktop.fallback_faces(chars, bold);
        assert_eq!(faces.len(), expected.len(), "{chars}: {faces:?}");
        if cfg!(target_os = "macos") {
            assert!(!faces.is_empty(), "a Mac has a face for {chars}");
        }
        // The tab's engine: the bundle alone, as in a browser.
        let mut tab = vellum_text::TextEngine::with_fonts(
            vellum_text::BUNDLED_FONTS.iter().map(|font| font.to_vec()),
        )
        .unwrap();
        let text = vellum_text::StyledText::from_spans([vellum_text::TextSpan::new(
            chars,
            vellum_text::SpanStyle { bold, ..vellum_text::SpanStyle::default() },
        )]);
        let lacking = tab.uncovered(&text);
        assert!(!lacking.is_empty(), "the bundle already maps {chars}");
        for (face, want) in faces.iter().zip(&expected) {
            let id = face["id"].as_str().unwrap();
            assert_eq!(id, want.id);
            assert_eq!(face["family"], want.family.as_str());
            assert_eq!(face["weight"], want.weight);
            assert_eq!(face["italic"], want.italic);
            assert_eq!(face["drawn"], want.drawn);
            assert_eq!(id.len(), 16);
            assert!(id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));

            let file = sidecar.get(&format!("/api/v1/fonts/{id}"));
            assert_eq!(file.status, 200, "{}", file.text());
            assert_eq!(file.header("content-type").as_deref(), Some("font/sfnt"));
            assert_eq!(file.header("x-content-type-options").as_deref(), Some("nosniff"));
            assert_eq!(
                file.header("cache-control").as_deref(),
                Some("private, max-age=31536000, immutable")
            );
            assert_eq!(Some(file.body.len()), face["bytes"].as_u64().and_then(|n| usize::try_from(n).ok()));
            let drawn = face["drawn"].as_bool().unwrap();
            tab.add_fallback_face(file.body, drawn).expect("the file is one font face");
        }
        // Covered for its weight: a bold character only by a bold face, as in a browser, and
        // the desktop may draw a bold run in a regular face. So the regular runs are the check.
        if !faces.is_empty() && !bold {
            assert!(tab.uncovered(&text).is_empty(), "{chars} is still missing a face in the tab");
        }
    }

    // Latin is in the tab already; spaces and joiners need nothing.
    assert!(listed("Hello", false).is_empty());
    assert!(listed(" \u{200d}\t", true).is_empty());
    assert!(listed("", false).is_empty());
    // A colour face is sent as its metrics: the tab draws its pictures itself.
    if cfg!(target_os = "macos") {
        let emoji = listed("😀", false);
        assert!(emoji.iter().any(|face| face["drawn"] == true), "{emoji:?}");
    }
}

/// The routes' refusals: nothing that names no listed face is ever a file, whatever it spells.
#[test]
fn a_font_route_serves_only_the_machines_faces() {
    let sidecar = Sidecar::start(&scratch("fonts-refused"));
    for id in [
        "0123456789abcdef",
        "0123456789ABCDEF",
        "0123456789abcde",
        "..%2F..%2Fetc%2Fpasswd",
        "%2FSystem%2FLibrary%2FFonts%2FHelvetica.ttc",
        "",
    ] {
        let answer = sidecar.get(&format!("/api/v1/fonts/{id}"));
        assert_eq!(answer.status, 404, "{id}: {}", answer.text());
        assert_eq!(answer.text(), "no such font\n", "{id}");
    }
    assert_eq!(sidecar.get("/api/v1/fonts").status, 400, "no chars");
    assert_eq!(sidecar.get("/api/v1/fonts?chars=a&bold=2").status, 400);
    let long = "%D7%A9".repeat(4 * 1024 / 2 + 1);
    assert_eq!(sidecar.get(&format!("/api/v1/fonts?chars={long}")).status, 400, "over 4 KiB");
    // `bold` left out is regular.
    let plain = sidecar.get(&format!("/api/v1/fonts?chars={}", encoded("שלום")));
    assert_eq!(plain.status, 200);
    let regular = sidecar.get(&format!("/api/v1/fonts?chars={}&bold=0", encoded("שלום")));
    assert_eq!(plain.json(), regular.json());

    // The token, as for every other route of a sidecar.
    for path in ["/api/v1/fonts?chars=a", "/api/v1/fonts/0123456789abcdef"] {
        assert_eq!(request(sidecar.port, "GET", path, &[], b"").status, 401, "{path}");
    }
    // Read-only.
    assert_eq!(sidecar.post_json("/api/v1/fonts", "{}").status, 405);
}

// ----- boards from an older build ---------------------------------------------------------

/// The loss VE found: a board saved with an older document schema is stamped as it loads, and
/// a stamp that only lived in memory made every later edit from a tab depend on a change the
/// file never had. Acknowledged, and gone. Two edits in a row, read back.
#[test]
fn edits_to_a_board_from_an_older_build_are_kept() {
    let dir = scratch("old-schema");
    std::fs::create_dir_all(dir.join("boards")).unwrap();
    {
        let mut board = Board::new();
        board.set_title("Old").unwrap();
        board.crdt().get_map("board").insert("schema", vellum_doc::SCHEMA_VERSION - 1).unwrap();
        board.crdt().commit();
        let mut db = BoardDb::open(dir.join("boards").join("old.vellum")).unwrap();
        db.save(&board).unwrap();
        db.close().unwrap();
    }
    let sidecar = Sidecar::start(&dir);
    add_sticky(&sidecar, "old", "made in a tab");
    add_sticky(&sidecar, "old", "and another");
    assert_eq!(snapshot(&sidecar, "old").item_count(), 2, "{}", sidecar.running.log());
}

/// A sticky with the given words, at the origin.
fn sticky(text: &str) -> NewItem {
    NewItem::new(
        ItemKind::Sticky { text: StyledText::plain(text), background: None },
        Placement::new(0.0, 0.0, 199.0, 228.0),
    )
}

/// One `/sync` exchange as a tab makes it: its version and a delta (empty for a poll). Answers
/// the reply's two halves, the server's version (encoded) and the updates behind it.
fn sync(sidecar: &Sidecar, id: &str, version: &Version, delta: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let version = version.encode();
    let mut frame = u32::try_from(version.len()).unwrap().to_le_bytes().to_vec();
    frame.extend_from_slice(&version);
    frame.extend_from_slice(delta);
    let reply = sidecar.post_bytes(
        &format!("/api/v1/boards/{}/sync", encoded(id)),
        "application/octet-stream",
        &frame,
    );
    assert_eq!(reply.status, 200, "{}", reply.text());
    let length = u32::from_le_bytes(reply.body[..4].try_into().unwrap()) as usize;
    (reply.body[4..4 + length].to_vec(), reply.body[4 + length..].to_vec())
}

/// The web tab's own conversation with a board from an older build, step for step
/// (`vellum-web`'s `push.rs` and `live.rs`):
///
/// - one document for the tab's life, read once from `/snapshot`;
/// - the first push exported since nothing (the pusher has no server version yet), every later
///   one since the server's version at the last push reply;
/// - a reply's updates applied before the next push;
/// - a poll between edits — the tab's version and no delta — whose updates are applied too.
///
/// The board is what an older desktop build left on disk: a schema-1 snapshot and an update
/// chunk after it. Before the fix every load of that snapshot stamped it again, by a fresh
/// peer, in memory only; each push reply and each poll handed the tab a stamp the file never
/// had, the tab's next edit depended on it, and the server acknowledged that edit and dropped
/// it (VE's report, coordination.md 15:52). After every push this checks what VE's client
/// checks — the server's version covers everything the tab holds — and at the end that a
/// fresh reader, a restarted velmd and the file itself all hold every edit.
#[test]
fn a_web_tab_pushing_and_polling_a_board_from_an_older_build_keeps_every_edit() {
    let dir = scratch("old-board-tab");
    let file = dir.join("boards").join("old.vellum");
    std::fs::create_dir_all(dir.join("boards")).unwrap();
    {
        let mut board = Board::new();
        board.set_title("Old").unwrap();
        board.crdt().get_map("board").insert("schema", vellum_doc::SCHEMA_VERSION - 1).unwrap();
        board.crdt().commit();
        let mut db = BoardDb::open(&file).unwrap();
        db.save(&board).unwrap();
        board.add(sticky("from the older build")).unwrap();
        db.save(&board).unwrap();
        db.close().unwrap();
        assert_eq!(BoardDb::open(&file).unwrap().chunk_count().unwrap(), 2);
    }

    let mut sidecar = Sidecar::start(&dir);
    let mut tab = snapshot(&sidecar, "old");
    // The pusher's `since`: the server's version as of its last push reply, none at first.
    let mut since = Version::empty();
    let mut written = vec!["from the older build".to_owned()];
    for round in 1..=4 {
        let words = format!("made in a tab, edit {round}");
        tab.add(sticky(&words)).unwrap();
        written.push(words);

        let delta = tab.export_since(&since).unwrap();
        let held = tab.crdt().oplog_vv();
        let (server, updates) = sync(&sidecar, "old", &tab.version(), &delta);
        let covered = loro::VersionVector::decode(&server).unwrap();
        assert!(
            covered.includes_vv(&held),
            "edit {round}: the server answered without part of what the tab sent \
             (acknowledged and lost)\n{}",
            sidecar.running.log()
        );
        if !updates.is_empty() {
            tab.apply(&updates).unwrap();
        }
        since = Version::decode(&server).unwrap();

        // `live.rs`: the tab's version, no delta; the answer is applied and its version
        // thrown away.
        let (_, polled) = sync(&sidecar, "old", &tab.version(), &[]);
        if !polled.is_empty() {
            tab.apply(&polled).unwrap();
        }
    }

    let words_of = |board: &Board| -> Vec<String> {
        let mut words: Vec<String> = board
            .items()
            .unwrap()
            .iter()
            .filter_map(|item| item.kind.text().map(StyledText::to_plain))
            .collect();
        words.sort();
        words
    };
    written.sort();
    assert_eq!(words_of(&tab), written, "the tab itself lost an edit");
    assert_eq!(words_of(&snapshot(&sidecar, "old")), written, "a fresh reader misses an edit");

    let (status, stopped) = sidecar.stop();
    assert!(status.success(), "{stopped}");
    let reread = BoardDb::open(&file).unwrap().load().unwrap().unwrap();
    assert_eq!(words_of(&reread), written, "the file misses an edit");
    let again = Sidecar::start(&dir);
    assert_eq!(words_of(&snapshot(&again, "old")), written, "a restarted velmd misses an edit");
}

// ----- export ----------------------------------------------------------------------------

/// A sticky's kind, with the words and the colour given.
fn sticky_kind(text: &str, background: Option<vellum_doc::Color>) -> ItemKind {
    ItemKind::Sticky { text: StyledText::plain(text), background }
}

/// A `width` × `height` PNG of one colour, straight RGBA.
fn solid_png(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
    let pixels: Vec<u8> = (0..width * height).flat_map(|_| rgba).collect();
    vellum_export::raster::encode_rgba_png(width, height, &pixels).unwrap()
}

/// Ids in the board [`export_fixture`] writes.
struct Fixture {
    frame: String,
    sticky: String,
}

/// The red of the fixture's picture.
const RED: [u8; 4] = [220, 30, 40, 255];
/// The fixture's coloured sticky.
const BLUE: vellum_doc::Color = vellum_doc::Color::rgb(0xA6, 0xCC, 0xF5);

/// A board with every kind the export writers treat differently — stickies with and without a
/// colour, a wrapping paragraph, a shape with a label, a frame with a sticky in it, a picture
/// the blob store holds as a PNG and one it holds as bytes no decoder names, an ink stroke and
/// a connector — written to `dir` the way the desktop leaves one, pictures in the blob store
/// beside it. `words` go on the first sticky, so a test can make the board wide.
fn export_fixture(dir: &Path, id: &str, words: &str) -> Fixture {
    std::fs::create_dir_all(dir.join("boards")).unwrap();
    let blobs = vellum_store::BlobStore::open(dir.join("blobs")).unwrap();
    let red = blobs.put(&solid_png(16, 12, RED)).unwrap().to_string();
    let unknown = blobs.put(b"bytes that no image decoder has a name for").unwrap().to_string();

    let mut board = Board::new();
    board.set_title("Export fixture").unwrap();
    let frame = board
        .add(NewItem::new(
            ItemKind::Frame { title: StyledText::plain("Plan A"), order: Some(1), speaker_notes: None },
            Placement::new(900.0, 150.0, 500.0, 320.0),
        ))
        .unwrap();
    board
        .add(
            NewItem::new(sticky_kind("Inside the frame", None), Placement::new(850.0, 150.0, 199.0, 228.0))
                .with_parent(frame),
        )
        .unwrap();
    let sticky = board
        .add(NewItem::new(sticky_kind(words, None), Placement::new(0.0, 0.0, 199.0, 228.0)))
        .unwrap();
    board
        .add(NewItem::new(sticky_kind("Blue note", Some(BLUE)), Placement::new(260.0, 0.0, 199.0, 228.0)))
        .unwrap();
    let paragraph = board
        .add(NewItem::new(
            ItemKind::Text {
                text: StyledText::plain(
                    "A paragraph long enough to wrap over several lines, which is where the \
                     desktop's shaping decides the breaks rather than the viewer's.",
                ),
            },
            Placement::new(130.0, 330.0, 300.0, 120.0),
        ))
        .unwrap();
    board
        .add(NewItem::new(
            ItemKind::Shape { form: "rectangle".to_owned(), text: StyledText::plain("Torque") },
            Placement::new(-230.0, 330.0, 160.0, 100.0),
        ))
        .unwrap();
    board
        .add(NewItem::new(ItemKind::Image { asset_id: red, crop: None }, Placement::new(-230.0, 0.0, 160.0, 120.0)))
        .unwrap();
    board
        .add(NewItem::new(
            ItemKind::Image { asset_id: unknown, crop: None },
            Placement::new(-230.0, 160.0, 80.0, 60.0),
        ))
        .unwrap();
    board
        .add(NewItem::new(
            ItemKind::Ink {
                points: vec![
                    vellum_doc::Point { x: 0.0, y: 0.0 },
                    vellum_doc::Point { x: 40.0, y: 25.0 },
                    vellum_doc::Point { x: 90.0, y: 10.0 },
                ],
                color: None,
                thickness: 4.0,
            },
            Placement::new(500.0, 400.0, 90.0, 25.0),
        ))
        .unwrap();
    let end = |target, anchor, arrowhead| vellum_doc::ConnectorEnd { target: Some(target), anchor, arrowhead };
    board
        .add(NewItem::new(
            ItemKind::Connector {
                start: end(sticky, (0.5, 1.0), vellum_doc::ArrowKind::None),
                end: end(paragraph, (0.5, 0.0), vellum_doc::ArrowKind::FilledTriangle),
                routing: vellum_doc::Routing::Straight,
                dash: vellum_doc::Dash::Solid,
                thickness: 2.0,
                color: None,
                captions: Vec::new(),
            },
            Placement::new(60.0, 200.0, 10.0, 10.0),
        ))
        .unwrap();
    let mut db = BoardDb::open(dir.join("boards").join(format!("{id}.vellum"))).unwrap();
    db.save(&board).unwrap();
    db.close().unwrap();
    Fixture { frame: frame.to_string(), sticky: sticky.to_string() }
}

/// Every word an SVG sets, run together with the spaces taken out, so a sticky's words are
/// found whichever lines the shaper broke them across.
fn words_in(svg: &str) -> String {
    let mut out = String::new();
    for line in svg.lines().map(str::trim) {
        if !(line.starts_with("<text") || line.starts_with("<tspan")) {
            continue;
        }
        if let Some((content, _)) = line.split_once('>').and_then(|(_, rest)| rest.split_once('<')) {
            out.push_str(content);
        }
    }
    out.retain(|c| !c.is_whitespace());
    out
}

/// How many page objects a PDF has: `/Type /Page`, not `/Type /Pages`.
fn pages(pdf: &[u8]) -> usize {
    let needle = b"/Type /Page";
    pdf.windows(needle.len() + 1)
        .filter(|window| window.starts_with(needle) && window[needle.len()] != b's')
        .count()
}

/// Decodes a PNG answer.
fn decoded(png: &[u8]) -> resvg::tiny_skia::Pixmap {
    resvg::tiny_skia::Pixmap::decode_png(png).expect("the answer is a PNG")
}

/// Everything the route will not write, each with its status and its one line; and a frame on
/// its own, which it will.
#[test]
fn the_export_route_says_what_it_will_not_write_and_exports_one_frame() {
    let dir = scratch("export-refusals");
    let fixture = export_fixture(&dir, "full", "Engine bay");
    {
        let mut db = BoardDb::open(dir.join("boards").join("loose.vellum")).unwrap();
        let mut board = Board::new();
        board.set_title("Loose").unwrap();
        board.add(NewItem::new(sticky_kind("No frame here", None), Placement::new(0.0, 0.0, 199.0, 228.0))).unwrap();
        db.save(&board).unwrap();
        db.close().unwrap();
    }
    let sidecar = Sidecar::start(&dir);
    let empty = create(&sidecar, "Empty");
    let get = |path: &str| sidecar.get(&format!("/api/v1/boards/{path}"));
    let said = |path: &str, status: u16, line: &str| {
        let got = get(path);
        assert_eq!((got.status, got.text().as_str()), (status, line), "{path}");
    };

    let format = "say format=svg, format=png or format=pdf\n";
    said("full/export", 400, format);
    said("full/export?format=jpg", 400, format);
    said("full/export?format=png&scale=9", 400, "scale is a number from 0.25 to 4\n");
    said("full/export?format=svg&scale=2", 400, "scale is for format=png only\n");
    said("full/export?format=svg&frame=plan", 400, "that is not an item id\n");
    said("nobody/export?format=svg", 404, "no such board\n");
    said("full/export?format=svg&frame=999%40999", 404, "no such frame\n");
    // A sticky is an item but not a frame.
    said(&format!("full/export?format=svg&frame={}", encoded(&fixture.sticky)), 404, "no such frame\n");
    for format in ["svg", "png", "pdf"] {
        said(
            &format!("{}/export?format={format}", encoded(&empty)),
            409,
            "there is nothing on this board to export\n",
        );
    }
    said("loose/export?format=pdf", 409, "this board has no frames, and a PDF is one page per frame\n");
    assert_eq!(get("loose/export?format=svg").status, 200);
    assert_eq!(get("loose/export?format=png").status, 200);

    // One frame: the frame and what is in it, and nothing else on the board.
    let frame = encoded(&fixture.frame);
    let svg = get(&format!("full/export?format=svg&frame={frame}"));
    assert_eq!(svg.status, 200, "{}", svg.text());
    let text = svg.text();
    let words = words_in(&text);
    assert!(words.contains("Insidetheframe"), "the frame's sticky is missing: {words}");
    assert!(!words.contains("Enginebay"), "a sticky outside the frame was exported: {words}");
    assert_eq!(text.matches("data-frame=\"true\"").count(), 1);
    let pdf = get(&format!("full/export?format=pdf&frame={frame}"));
    assert_eq!(pdf.status, 200, "{}", pdf.text());
    assert_eq!(pages(&pdf.body), 1, "a frame is one page");
    assert_eq!(pages(&get("full/export?format=pdf").body), 1, "the board has one frame");
    let png = decoded(&get(&format!("full/export?format=png&frame={frame}&scale=1")).body);
    // The frame is 500 × 320; its title is drawn above it, inside the picture.
    assert_eq!(png.width(), 500);
    assert!(png.height() > 320 && png.height() < 360, "{}", png.height());
}

// ----- export, held to the desktop's own files ------------------------------------------

/// The export tests that hold the route to the desktop app's own code: the same scene, the
/// same writers, the same bytes. `vellum-app` is a dev-dependency only where the desktop app
/// builds (see `Cargo.toml`), so these are left out on Linux, where Velm's desktop is not
/// supported; the route's other tests, above, run everywhere.
#[cfg(any(target_os = "macos", target_os = "windows"))]
mod against_the_desktop {
    use super::*;

    /// The desktop's own font answer for a PDF — none — or the tab's for a wide one: the bundled
    /// Inter. Pictures always through the desktop's `BlobAssets`.
    struct DesktopPictures<'a> {
        blobs: vellum_app::export::BlobAssets<'a>,
        inter: bool,
    }

    static INTER: vellum_app::export::BundledFonts = vellum_app::export::BundledFonts;

    impl vellum_app::export::ExportAssets for DesktopPictures<'_> {
        fn image(&self, asset_id: &str) -> Option<vellum_export::ImageData> {
            self.blobs.image(asset_id)
        }

        fn font(&self, font: &vellum_export::FontSpec) -> Option<&[u8]> {
            if self.inter { INTER.font(font) } else { None }
        }
    }

    /// `work` over the source the desktop's `export_vector` builds for this board — its
    /// `BlobAssets` over the blob store, shaped by its own text engine (`TextCache::new`, the
    /// painter's), step for step — with the bundled Inter offered as fonts when `inter`; and over
    /// that engine.
    fn with_desktop_source<T>(
        dir: &Path,
        id: &str,
        inter: bool,
        work: impl FnOnce(
            &vellum_project::export::BoardExport<'_, DesktopPictures<'_>>,
            &mut vellum_text::TextEngine,
        ) -> T,
    ) -> T {
        let board = BoardDb::open(dir.join("boards").join(format!("{id}.vellum")))
            .unwrap()
            .load()
            .unwrap()
            .unwrap();
        let store = vellum_store::BlobStore::open(dir.join("blobs")).unwrap();
        let mut projection = vellum_app::project::Projection::new();
        projection.rebuild(&board).unwrap();
        let title = {
            let name = board.title();
            (!name.trim().is_empty()).then(|| name.trim().to_owned())
        };
        let assets = DesktopPictures { blobs: vellum_app::export::BlobAssets(&store), inter };
        let mut source =
            vellum_project::export::BoardExport::<DesktopPictures<'_>>::new(&projection, assets, title);
        source.load_images();
        let mut text = vellum_app::text::TextCache::new().unwrap();
        source.shape_text(text.engine_mut());
        work(&source, text.engine_mut())
    }

    /// The scene the desktop's `export_vector` collects for this board.
    fn desktop_scene(dir: &Path, id: &str, inter: bool) -> vellum_export::Scene {
        with_desktop_source(dir, id, inter, |source, _| {
            vellum_export::Scene::collect(source, &vellum_export::Scope::Board).unwrap()
        })
    }

    /// The PDF the desktop's `export_vector` writes for this board, through its door
    /// (`vellum_project::pictured::pdf`): each line the writer cannot set drawn by the painter's
    /// engine, its words invisible over the picture.
    fn desktop_pdf(dir: &Path, id: &str, inter: bool) -> vellum_project::pictured::Written {
        with_desktop_source(dir, id, inter, |source, engine| {
            vellum_project::pictured::pdf(
                source,
                engine,
                &vellum_export::Scope::Board,
                &vellum_export::pdf::PdfOptions::new(),
            )
            .unwrap()
        })
    }

    /// What the desktop writes for this board: its SVG, or its PDF.
    fn desktop_file(dir: &Path, id: &str, pdf: bool) -> Vec<u8> {
        if pdf {
            desktop_pdf(dir, id, false).bytes
        } else {
            vellum_export::svg::write(&desktop_scene(dir, id, false), &vellum_export::svg::SvgOptions::default())
                .unwrap()
                .into_bytes()
        }
    }

    /// Every string a PDF's `/ToUnicode` maps maps a code to: what a reader copies, character
    /// by character. The CMaps are not compressed (`vellum-export` deflates pictures only).
    fn copied_characters(pdf: &[u8]) -> std::collections::BTreeSet<String> {
        let text = String::from_utf8_lossy(pdf);
        let mut found = std::collections::BTreeSet::new();
        for line in text.lines() {
            let Some((code, rest)) = line.split_once("> <") else { continue };
            let (Some(code), Some(units)) = (code.strip_prefix('<'), rest.strip_suffix('>')) else { continue };
            let hex = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_hexdigit());
            if !(hex(code) && hex(units) && (code.len() == 2 || code.len() == 4) && units.len() % 4 == 0) {
                continue;
            }
            let units: Vec<u16> =
                (0..units.len()).step_by(4).map(|at| u16::from_str_radix(&units[at..at + 4], 16).unwrap()).collect();
            found.insert(String::from_utf16(&units).expect("a ToUnicode entry is UTF-16"));
        }
        found
    }

    /// How many times `needle` is in `haystack`.
    fn count(haystack: &[u8], needle: &[u8]) -> usize {
        haystack.windows(needle.len()).filter(|window| *window == needle).count()
    }

    /// `actual == expected`, and on a failure where the two first part, rather than two
    /// hundred-kilobyte dumps.
    fn assert_same_bytes(actual: &[u8], expected: &[u8], what: &str) {
        if actual == expected {
            return;
        }
        let at = actual.iter().zip(expected).position(|(a, b)| a != b).unwrap_or(actual.len().min(expected.len()));
        let around = |bytes: &[u8]| String::from_utf8_lossy(&bytes[at.saturating_sub(80)..(at + 80).min(bytes.len())]).into_owned();
        panic!(
            "{what}: {} bytes against the desktop's {}, first apart at byte {at}\n velmd:   …{}…\n desktop: …{}…",
            actual.len(),
            expected.len(),
            around(actual),
            around(expected)
        );
    }

    fn holds(haystack: &[u8], needle: &[u8]) -> bool {
        haystack.windows(needle.len()).any(|window| window == needle)
    }

    /// The straight RGB of one pixel. The exports here are opaque, so premultiplied is straight.
    fn rgb(pixmap: &resvg::tiny_skia::Pixmap, x: f64, y: f64) -> [u8; 3] {
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let pixel = pixmap.pixel(x as u32, y as u32).expect("inside the picture");
        assert_eq!(pixel.alpha(), 255, "the ground is opaque");
        [pixel.red(), pixel.green(), pixel.blue()]
    }

    fn near(actual: [u8; 3], expected: [u8; 3], slack: u8, what: &str) {
        let close = actual.iter().zip(expected).all(|(a, e)| a.abs_diff(e) <= slack);
        assert!(close, "{what}: {actual:?}, expected {expected:?} within {slack}");
    }

    /// The desktop's `export_vector`, held to its own bytes: the SVG and the PDF this route writes
    /// for a board are the files the desktop writes for it — the same pictures named the same way,
    /// the same line breaks from the same shaper, the same writers — byte for byte.
    #[test]
    fn an_exported_svg_or_pdf_is_the_desktops_own_file_byte_for_byte() {
        let dir = scratch("export-parity");
        export_fixture(&dir, "parity", "Engine bay");
        // Made before velmd starts, so the two never hold the file at once.
        let svg = desktop_file(&dir, "parity", false);
        let pdf = desktop_file(&dir, "parity", true);
        let sidecar = Sidecar::start(&dir);

        // The token gate is the snapshot's: nothing without it.
        let path = "/api/v1/boards/parity/export?format=svg";
        assert_eq!(request(sidecar.port, "GET", path, &[], b"").status, 401);

        let got = sidecar.get(path);
        assert_eq!(got.status, 200, "{}", got.text());
        assert_eq!(got.header("content-type").as_deref(), Some("image/svg+xml"));
        let policy = got.header("content-security-policy").unwrap_or_default();
        assert!(policy.starts_with("sandbox;") && policy.contains("default-src 'none'"), "{policy}");
        assert_eq!(
            got.header("content-disposition").as_deref(),
            Some("attachment; filename=\"Export fixture.svg\"; filename*=UTF-8''Export%20fixture.svg")
        );
        assert_same_bytes(&got.body, &svg, "the SVG");
        // And the parity is over a board that exercises it: the picture went in as the PNG it is,
        // the unnamed bytes as the desktop's fallback type, and the paragraph broke into lines.
        let text = got.text();
        assert!(text.contains("href=\"data:image/png;base64,"), "no PNG picture in the SVG");
        assert!(text.contains("href=\"data:application/octet-stream;base64,"), "no fallback picture");
        assert!(text.matches("data-frame=\"true\"").count() == 1, "the frame is missing");
        let words = words_in(&text);
        assert!(words.contains("Enginebay") && words.contains("Insidetheframe"), "{words}");
        let wrapped = text.lines().filter(|line| line.contains("<text") && !line.contains("frame-title")).count();
        assert!(wrapped >= 6, "the paragraph did not break into lines ({wrapped} text lines)");

        let got = sidecar.get("/api/v1/boards/parity/export?format=pdf");
        assert_eq!(got.status, 200, "{}", got.text());
        assert_eq!(got.header("content-type").as_deref(), Some("application/pdf"));
        assert!(got.body.starts_with(b"%PDF-"), "not a PDF");
        assert_same_bytes(&got.body, &pdf, "the PDF");
        // Latin-1 words: no font embedded, as on the desktop.
        assert!(!holds(&got.body, b"/FontFile2"), "a Latin-1 PDF embedded a font");
    }

    /// The one place this route parts from the desktop, on purpose and as the tab's export does:
    /// a PDF whose words go past Latin-1 embeds the bundled Inter, so the words Inter can set stay
    /// text; the desktop embeds no face and draws such lines as pictures, their words invisible
    /// over them. Through the same door either way. Its SVG is still the desktop's.
    #[test]
    fn a_pdf_with_words_past_latin1_embeds_inter_where_the_desktop_embeds_no_face() {
        let dir = scratch("export-wide");
        export_fixture(&dir, "wide", "Çalışma planı");
        let desktop = desktop_file(&dir, "wide", true);
        let with_inter = desktop_pdf(&dir, "wide", true).bytes;
        let svg = desktop_file(&dir, "wide", false);
        let sidecar = Sidecar::start(&dir);

        let got = sidecar.get("/api/v1/boards/wide/export?format=pdf");
        assert_eq!(got.status, 200, "{}", got.text());
        assert_same_bytes(&got.body, &with_inter, "the wide PDF");
        assert!(holds(&got.body, b"/FontFile2"), "Inter was not embedded");
        assert!(!holds(&desktop, b"/FontFile2") && got.body != desktop);

        let got = sidecar.get("/api/v1/boards/wide/export?format=svg");
        assert_same_bytes(&got.body, &svg, "the wide SVG");
        assert!(words_in(&got.text()).contains("Çalışmaplanı"), "{}", words_in(&got.text()));
    }

    /// Words no PDF font here can set — Arabic, Japanese, Thai, emoji — are drawn by the server's
    /// shaper where their lines go, with the words set invisibly over each picture, so the file
    /// can be searched and copied: the desktop's door, byte for byte, with Inter offered as the
    /// tab offers it. Turkish and Latin stay text in Inter; the desktop, with no face, pictures
    /// the Turkish line too.
    #[test]
    fn a_pdf_draws_what_no_font_here_can_set_and_keeps_its_words() {
        const PICTURED: [&str; 4] = ["مرحبا بالعالم", "東京へようこそ", "สวัสดีครับ", "🎉 🚀 👋🏽"];
        const TURKISH: &str = "Çalışma planı";
        let dir = scratch("export-scripts");
        std::fs::create_dir_all(dir.join("boards")).unwrap();
        let mut board = Board::new();
        board.set_title("Scripts").unwrap();
        let frame = board
            .add(NewItem::new(
                ItemKind::Frame { title: StyledText::plain("Every script"), order: Some(1), speaker_notes: None },
                Placement::new(0.0, 0.0, 1400.0, 700.0),
            ))
            .unwrap();
        let words: Vec<&str> = PICTURED.iter().copied().chain([TURKISH, "Plain words"]).collect();
        for (index, text) in words.iter().enumerate() {
            let (column, row) = (index % 3, index / 3);
            #[allow(clippy::cast_precision_loss)]
            let at = Placement::new(-450.0 + 450.0 * column as f64, -160.0 + 320.0 * row as f64, 300.0, 240.0);
            board.add(NewItem::new(sticky_kind(text, None), at).with_parent(frame)).unwrap();
        }
        let mut db = BoardDb::open(dir.join("boards").join("scripts.vellum")).unwrap();
        db.save(&board).unwrap();
        db.close().unwrap();
        let with_inter = desktop_pdf(&dir, "scripts", true);
        let desktop = desktop_pdf(&dir, "scripts", false);
        let sidecar = Sidecar::start(&dir);

        let got = sidecar.get("/api/v1/boards/scripts/export?format=pdf");
        assert_eq!(got.status, 200, "{}", got.text());
        assert_eq!(pages(&got.body), 1);
        assert_same_bytes(&got.body, &with_inter.bytes, "the PDF of every script");
        // A picture for each line Inter cannot set (a sticky fits its words, so one may wrap),
        // each with its words over it, and no empty box.
        assert!(with_inter.lines >= PICTURED.len(), "{} lines drawn as pictures", with_inter.lines);
        assert_eq!(with_inter.boxes, 0, "a character no face on this machine has");
        assert_eq!(with_inter.left, 0);
        assert!(count(&got.body, b"/Subtype /Image") >= with_inter.lines, "a pictured line has no picture");
        assert_eq!(count(&got.body, b"\n3 Tr\n"), with_inter.lines, "a picture without its invisible words");
        // Every character of every sticky is something a reader can copy: the pictured lines'
        // through the invisible fonts, the Turkish and Latin through Inter's map.
        let copied = copied_characters(&got.body);
        for text in &words {
            let missing: Vec<char> =
                text.chars().filter(|ch| !ch.is_whitespace() && !copied.contains(&ch.to_string())).collect();
            assert!(missing.is_empty(), "{text:?}: {missing:?} cannot be copied from the PDF");
        }
        assert!(holds(&got.body, b"/FontFile2"), "Inter was not embedded for the Turkish line");
        // The desktop: no face, so the Turkish line is a picture as well, and nothing is embedded.
        assert!(desktop.lines > with_inter.lines, "the desktop pictured {} lines", desktop.lines);
        assert!(!holds(&desktop.bytes, b"/FontFile2"));
        let copied = copied_characters(&desktop.bytes);
        assert!(TURKISH.chars().filter(|ch| !ch.is_whitespace()).all(|ch| copied.contains(&ch.to_string())));
    }

    /// The PNG is the SVG drawn on the CPU over the board's ground: the board's colour where it
    /// has one, pictures and words drawn, the size its scale asks for — and close, pixel for
    /// pixel, to what `vellum-export`'s own CPU rasteriser makes of the same scene, which is a
    /// second renderer written separately.
    #[test]
    fn an_exported_png_is_the_board_drawn_on_the_cpu_over_its_own_ground() {
        let dir = scratch("export-png");
        std::fs::create_dir_all(dir.join("boards")).unwrap();
        let blobs = vellum_store::BlobStore::open(dir.join("blobs")).unwrap();
        let red = blobs.put(&solid_png(16, 12, RED)).unwrap().to_string();
        let ground = vellum_doc::Color::rgb(0xF0, 0xE6, 0xD2);
        let mut board = Board::new();
        board.set_title("Pixels").unwrap();
        board.set_background(vellum_doc::Background { color: Some(ground), ..board.background() }).unwrap();
        // No frame, so the picture is the scene's bounds exactly: (-300, -150) to (300, 150).
        board.add(NewItem::new(sticky_kind("", Some(BLUE)), Placement::new(-200.0, -50.0, 200.0, 200.0))).unwrap();
        board.add(NewItem::new(ItemKind::Image { asset_id: red, crop: None }, Placement::new(200.0, -50.0, 200.0, 200.0))).unwrap();
        board
            .add(NewItem::new(
                ItemKind::Text { text: StyledText::plain("Torque figures") },
                Placement::new(0.0, 100.0, 600.0, 100.0),
            ))
            .unwrap();
        let mut db = BoardDb::open(dir.join("boards").join("pixels.vellum")).unwrap();
        db.save(&board).unwrap();
        db.close().unwrap();

        // The independent renderer's picture, with the bundled font so it can draw the words too.
        let scene = desktop_scene(&dir, "pixels", true);
        let request = vellum_export::RasterRequest::scene(&scene, 1.0)
            .with_background(vellum_export::Color::rgba(ground.r, ground.g, ground.b, 255));
        use vellum_export::Rasteriser as _;
        let reference = vellum_export::CpuRasteriser.rasterise(&scene, &request).unwrap();

        let sidecar = Sidecar::start(&dir);
        let got = sidecar.get("/api/v1/boards/pixels/export?format=png&scale=1");
        assert_eq!(got.status, 200, "{}", got.text());
        assert_eq!(got.header("content-type").as_deref(), Some("image/png"));
        let png = decoded(&got.body);
        assert_eq!((png.width(), png.height()), (reference.width, reference.height));
        let (left, top) = (scene.bounds.x, scene.bounds.y);
        let at = |x: f64, y: f64| rgb(&png, x - left, y - top);

        near(at(-290.0, 140.0), [ground.r, ground.g, ground.b], 0, "the ground");
        near(at(-280.0, -140.0), [BLUE.r, BLUE.g, BLUE.b], 1, "the sticky");
        near(at(200.0, -50.0), [RED[0], RED[1], RED[2]], 1, "the picture");
        // The words were drawn: dark pixels where the text item is, none above it.
        let dark = |x0: f64, x1: f64, y0: f64, y1: f64| {
            let mut count = 0;
            let mut y = y0;
            while y < y1 {
                let mut x = x0;
                while x < x1 {
                    if at(x, y).iter().all(|channel| *channel < 110) {
                        count += 1;
                    }
                    x += 1.0;
                }
                y += 1.0;
            }
            count
        };
        assert!(dark(-290.0, 290.0, 55.0, 145.0) > 150, "no words were drawn");

        // Against the second renderer. Above the words — the ground, the sticky's rounded box,
        // the picture stretched into its box — the two agree to within a level.
        let width = png.width() as usize;
        let theirs = |x: usize, y: usize| {
            let index = (y * width + x) * 4;
            [reference.rgba[index], reference.rgba[index + 1], reference.rgba[index + 2]]
        };
        let ours = |x: usize, y: usize| {
            let pixel = png.pixels()[y * width + x];
            [pixel.red(), pixel.green(), pixel.blue()]
        };
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let words_from = (50.0 - top) as usize;
        let (mut total, mut count) = (0u64, 0u64);
        for y in 0..words_from {
            for x in 0..width {
                let (a, b) = (ours(x, y), theirs(x, y));
                total += a.iter().zip(b).map(|(a, b)| u64::from(a.abs_diff(b))).sum::<u64>();
                count += 3;
            }
        }
        let mean = total as f64 / count as f64;
        assert!(mean < 0.5, "above the words the PNG is {mean:.2} levels a channel from vellum-export's");
        // The words: the same ink in the same place. Not the same pixels — that renderer sets each
        // glyph at its own advance with no kerning, and says so — so the ink's extent, top to
        // bottom exactly and left to right within what kerning moves.
        let ink = |pixel: &dyn Fn(usize, usize) -> [u8; 3]| {
            let mut extent: Option<(usize, usize, usize, usize)> = None;
            for y in words_from..png.height() as usize {
                for x in 0..width {
                    if pixel(x, y).iter().all(|channel| *channel < 110) {
                        let (l, t, r, b) = extent.unwrap_or((x, y, x, y));
                        extent = Some((l.min(x), t.min(y), r.max(x), b.max(y)));
                    }
                }
            }
            extent.expect("ink in the words' box")
        };
        let (mine, second) = (ink(&ours), ink(&theirs));
        let close = |a: usize, b: usize, slack: usize| a.abs_diff(b) <= slack;
        assert!(
            close(mine.0, second.0, 1) && close(mine.1, second.1, 1) && close(mine.3, second.3, 1)
                && close(mine.2, second.2, 12),
            "the words' ink (left, top, right, bottom): resvg {mine:?}, vellum-export {second:?}"
        );

        // The scale is pixels a board unit, and the default is two.
        let twice = decoded(&sidecar.get("/api/v1/boards/pixels/export?format=png").body);
        assert_eq!((twice.width(), twice.height()), (reference.width * 2, reference.height * 2));
        let half = decoded(&sidecar.get("/api/v1/boards/pixels/export?format=png&scale=0.5").body);
        assert_eq!((half.width(), half.height()), (reference.width / 2, reference.height / 2));
    }
}
