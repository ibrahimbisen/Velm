//! `velmd` — the Velm board server.
//!
//! # RULE ZERO, in code rather than in prose
//!
//! The boards this program handles are a migration of real Miro boards that **cannot be
//! re-imported**: the `.rtb` backups are encrypted, and Miro's REST API returns no content
//! for 46% of items. A board lost here is very likely lost for good.
//!
//! So this binary has one absolute property, and it is worth stating before anything else:
//!
//! **`velmd` removes a file in one case only: a board a person deletes permanently from
//! Recently deleted.** That is the desktop's `Library::purge`, step for step — the `.vellum`,
//! then the `-wal` and `-shm` beside it — reached only from Recently deleted, for a board
//! already there, behind the tab's own confirmation (the manager's decision: the tab's Delete
//! permanently behaves as the app's). No subcommand, no other request and no other code path
//! unlinks a `.vellum`, a blob, or anything else, and nothing is ever renamed.
//! `crates/velmd/tests/rule_zero.rs` greps this crate's own source for
//! `remove_file`/`remove_dir_all`/`rename` and fails the build on any hit outside
//! `library_api::remove_board`. That test is the enforcement; this comment is only the
//! explanation.
//!
//! # The subcommands, and why they are separate
//!
//! Migration is three steps rather than one because each answers a different question, and
//! stopping between them is the point:
//!
//! - `manifest` — *what is on the Mac?* A pure file walk with BLAKE3. **It opens nothing
//!   with SQLite**, which is not fussiness: [`vellum_store::BoardDb::open`] is not read-only
//!   (it runs `CREATE TABLE IF NOT EXISTS`, may bump `user_version`, and WAL mode creates a
//!   `-wal` sidecar). A tool pointed at the user's live boards must be incapable of touching
//!   them, and the way to be incapable is to have no SQLite in the code path at all.
//! - `verify` — *did the copy arrive intact?* Recompute every hash, diff against the
//!   manifest. Answers in bytes, before anything semantic is attempted.
//! - `import` — *are the copies actually readable as boards?* Copies into the live data
//!   directory, then runs recovery/integrity/load **on the copies only**.
//!
//! Then two exports and the server itself:
//!
//! - `snapshot` / `blobs` — one board's document bytes and one board's pictures, which is
//!   what a browser client consumes. `serve` is these two with the HTTP put back on.
//! - `serve` — the server the browser talks to. ⚠ **Routes write**, and this line said the
//!   opposite for as long as there were none: `POST /sync` merges a client's edits into a
//!   board, `POST /api/v1/import` creates one from a Miro clipboard payload, `POST
//!   /api/v1/boards` creates an empty one, `.../rename` changes a title inside a document,
//!   `.../duplicate` copies a board, and more — `serve.rs`'s RULE ZERO section lists every
//!   one. None of them can destroy a board and none of them removes or renames a file. What
//!   is still true is the sentence that follows, and it is the one that matters most: it opens
//!   boards with SQLite, so **point `--data` at a copy** — `serve.rs` refuses the desktop
//!   app's own directory by name rather than trusting this sentence to be read. With
//!   `--sidecar` it is another program's child; see `lifecycle.rs` and
//!   `docs/embed/sidecar.md`.

use std::path::PathBuf;
use std::process::ExitCode;

/// `eprintln!` that cannot panic. Every log line in this crate goes through it.
///
/// ⚠ `eprintln!` panics when its write fails, and in sidecar mode that write fails as a
/// matter of course: when the app that started velmd ends, the pipes it held for velmd's stdout
/// and stderr close with it, and the next line is EPIPE. A panic there cuts a request off half
/// way — inside `sync::sync_one` it would poison the board lock — during exactly the stop that
/// is meant to be clean. A line nobody can read any more is dropped instead. (Found by VC
/// against a real sidecar; `docs/embed/sidecar.md` "Output".)
macro_rules! elog {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), $($arg)*);
    }};
}

/// `println!` that cannot panic, for the same reason as [`elog`]: a closed stdout — a parent
/// that went away, or `velmd --help | head` — drops the text instead of crashing the program.
macro_rules! out {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stdout(), $($arg)*);
    }};
}

mod accounts;
mod archives;
mod blobs;
mod export;
mod fonts;
mod history;
mod library_api;
mod lifecycle;
mod links;
mod manage;
mod manifest;
mod migrate;
mod paste;
mod prefs;
mod search;
mod serve;
mod sync;

use lifecycle::{Fatal, exit};

const USAGE: &str = "\
velmd — the Velm board server

USAGE:
    velmd manifest --data <DIR> --out <FILE>
    velmd verify   --data <DIR> --manifest <FILE>
    velmd import   --from <DIR> --data <DIR>
    velmd snapshot --board <FILE> --out <FILE>
    velmd blobs    --board <FILE> --blobs <DIR> --out <DIR>
    velmd serve    (--data <DIR> --blobs <DIR> | --data-dir <DIR>) [--web <DIR>]
                   [--addr <IP:PORT> | --port <N>] [--app-origin <ORIGIN>]...
                   [--behind-https] [--parent-pid <PID>]          (token: $VELMD_TOKEN)
    velmd serve    --sidecar --data-dir <DIR> [--port <N>] [--web <DIR>]
                   [--app-origin <ORIGIN>]... [--parent-pid <PID>] [--no-stdin-watch]
                   (token: $VELMD_TOKEN, required, at least 32 characters)
    velmd --version

--sidecar runs velmd as another program's child: it binds 127.0.0.1 only (port 0 = any free
port), prints one JSON line on stdout when it is ready, needs the token for every API route,
and stops when stdin closes or the parent process ends. See docs/embed/sidecar.md.
Exit codes: 0 stopped cleanly, 64 bad arguments, 75 the data folder is in use, 1 anything else.

Nothing in this program removes a file. Migration copies; it never moves.
";

/// The usage text on stdout. A closed stdout drops it rather than panicking (see [`out`]).
fn print_usage() {
    use std::io::Write as _;
    let _ = write!(std::io::stdout(), "{USAGE}");
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("serve") {
        return serve_main(&args[1..]);
    }
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            elog!("velmd: {error:#}");
            ExitCode::FAILURE
        }
    }
}

fn run(args: &[String]) -> anyhow::Result<()> {
    let Some(command) = args.first().map(String::as_str) else {
        print_usage();
        return Ok(());
    };
    match command {
        "--version" | "-V" => {
            out!("velmd {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        "--help" | "-h" | "help" => {
            print_usage();
            Ok(())
        }
        "manifest" => {
            let data = flag(args, "--data")?;
            let out = flag(args, "--out")?;
            manifest::write(&data, &out)
        }
        "verify" => {
            let data = flag(args, "--data")?;
            let file = flag(args, "--manifest")?;
            migrate::verify(&data, &file)
        }
        "snapshot" => {
            let board = flag(args, "--board")?;
            let out = flag(args, "--out")?;
            migrate::snapshot(&board, &out)
        }
        "blobs" => {
            let board = flag(args, "--board")?;
            let blobs = flag(args, "--blobs")?;
            let out = flag(args, "--out")?;
            migrate::export_blobs(&board, &blobs, &out)
        }
        "import" => {
            let from = flag(args, "--from")?;
            let data = flag(args, "--data")?;
            migrate::import(&from, &data)
        }
        other => {
            print_usage();
            anyhow::bail!("unknown command {other:?}")
        }
    }
}

/// `velmd serve ...`: parse strictly, run, and turn the outcome into an exit code.
///
/// Separate from [`run`] because its failures are typed: a host reading the exit code must be
/// able to tell "these arguments can never work" (64) from "another velmd has this folder,
/// try again later" (75) from anything else (1), and in sidecar mode it reads the same answer
/// as one JSON line on stdout.
fn serve_main(args: &[String]) -> ExitCode {
    let sidecar = args.iter().any(|a| a == "--sidecar");
    if sidecar {
        // First, before anything can print: stdout is the host's from here on.
        lifecycle::reserve_stdout();
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        lifecycle::say(USAGE.trim_end());
        return ExitCode::SUCCESS;
    }
    match serve_options(args).and_then(serve::run) {
        Ok(()) => ExitCode::from(exit::CLEAN),
        Err(fatal) => {
            elog!("velmd: {fatal}");
            if sidecar {
                lifecycle::emit(&lifecycle::error_line(&fatal));
            }
            ExitCode::from(fatal.exit)
        }
    }
}

/// The `serve` arguments, every one checked.
///
/// ⚠ **Strict where [`flag`] is lenient, on purpose.** An unknown flag, a repeated one or a
/// value that is missing is refused rather than ignored: the caller is usually a program, and
/// a sidecar that quietly ignores `--parent-pid` because of a typo is one that outlives its
/// app. `--app-origin` alone may repeat, and it also takes a comma-separated list.
fn serve_options(args: &[String]) -> Result<serve::Config, Fatal> {
    #[derive(Default)]
    struct Seen {
        data: Option<PathBuf>,
        blobs: Option<PathBuf>,
        data_dir: Option<PathBuf>,
        web: Option<PathBuf>,
        addr: Option<String>,
        port: Option<String>,
        parent_pid: Option<String>,
        origins: Vec<String>,
        behind_https: bool,
        sidecar: bool,
        no_stdin_watch: bool,
    }
    fn once<T>(slot: &mut Option<T>, name: &str, value: T) -> Result<(), Fatal> {
        if slot.is_some() {
            return Err(Fatal::usage(format!("{name} was given twice")));
        }
        *slot = Some(value);
        Ok(())
    }

    let mut seen = Seen::default();
    let mut at = 0;
    while at < args.len() {
        let name = args[at].as_str();
        let takes_value = matches!(
            name,
            "--data"
                | "--blobs"
                | "--data-dir"
                | "--web"
                | "--addr"
                | "--port"
                | "--parent-pid"
                | "--app-origin"
        );
        let value = if takes_value {
            let Some(value) = args.get(at + 1).filter(|v| !v.starts_with("--")) else {
                return Err(Fatal::usage(format!("{name} needs a value after it")));
            };
            at += 2;
            value.clone()
        } else {
            at += 1;
            String::new()
        };
        match name {
            "--data" => once(&mut seen.data, name, PathBuf::from(value))?,
            "--blobs" => once(&mut seen.blobs, name, PathBuf::from(value))?,
            "--data-dir" => once(&mut seen.data_dir, name, PathBuf::from(value))?,
            "--web" => once(&mut seen.web, name, PathBuf::from(value))?,
            "--addr" => once(&mut seen.addr, name, value)?,
            "--port" => once(&mut seen.port, name, value)?,
            "--parent-pid" => once(&mut seen.parent_pid, name, value)?,
            "--app-origin" => {
                for origin in value.split(',').map(str::trim).filter(|o| !o.is_empty()) {
                    serve::valid_origin(origin).map_err(Fatal::usage)?;
                    if !seen.origins.iter().any(|known| known == origin) {
                        seen.origins.push(origin.to_owned());
                    }
                }
            }
            "--behind-https" => seen.behind_https = true,
            "--sidecar" => seen.sidecar = true,
            "--no-stdin-watch" => seen.no_stdin_watch = true,
            other => {
                return Err(Fatal::usage(format!(
                    "{other:?} is not an argument `velmd serve` understands (see velmd --help)"
                )));
            }
        }
    }

    let (data, blobs, create_folders) = match (seen.data_dir, seen.data, seen.blobs) {
        (Some(dir), None, None) => (dir.join("boards"), dir.join("blobs"), true),
        (None, Some(data), Some(blobs)) => (data, blobs, false),
        (Some(_), _, _) => {
            return Err(Fatal::usage(
                "--data-dir replaces --data and --blobs; give one or the other",
            ));
        }
        _ => return Err(Fatal::usage("give --data <DIR> and --blobs <DIR>, or --data-dir <DIR>")),
    };

    let port = match &seen.port {
        Some(raw) => Some(raw.parse::<u16>().map_err(|_| {
            Fatal::usage(format!("--port must be a number from 0 to 65535, not {raw:?}"))
        })?),
        None => None,
    };
    let addr: std::net::SocketAddr = match (&seen.addr, port) {
        (Some(_), Some(_)) => {
            return Err(Fatal::usage("--addr and --port both name the address; give one"));
        }
        (Some(raw), None) => raw.parse().map_err(|e| {
            Fatal::usage(format!("--addr must be like 127.0.0.1:8787, not {raw:?} ({e})"))
        })?,
        (None, Some(port)) => std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        // A sidecar's default is any free port; a server's is the one its docs name.
        (None, None) if seen.sidecar => std::net::SocketAddr::from(([127, 0, 0, 1], 0)),
        (None, None) => std::net::SocketAddr::from(([127, 0, 0, 1], 8787)),
    };

    let parent_pid = match &seen.parent_pid {
        Some(raw) => match raw.parse::<u32>() {
            Ok(pid) if pid > 0 => Some(pid),
            _ => {
                return Err(Fatal::usage(format!(
                    "--parent-pid must be a process id, not {raw:?}"
                )));
            }
        },
        None => None,
    };

    // ⚠ The token comes from the environment, never from a flag. An argument is visible in
    // `ps` to every account on the machine and lands in shell history; this is a secret
    // guarding boards that cannot be re-imported.
    let token = std::env::var("VELMD_TOKEN").ok().filter(|t| !t.is_empty());

    let sidecar = if seen.sidecar {
        if seen.addr.is_some() {
            return Err(Fatal::usage(
                "a sidecar listens on 127.0.0.1 only: give --port, not --addr",
            ));
        }
        if seen.behind_https {
            return Err(Fatal::usage("a sidecar is never behind a proxy: drop --behind-https"));
        }
        match &token {
            None => {
                return Err(Fatal::usage(
                    "a sidecar needs a token in $VELMD_TOKEN (never on the command line)",
                ));
            }
            Some(token) if token.chars().count() < serve::MIN_SIDECAR_TOKEN => {
                return Err(Fatal::usage(format!(
                    "$VELMD_TOKEN is too short for a sidecar: at least {} characters",
                    serve::MIN_SIDECAR_TOKEN
                )));
            }
            Some(token) if !token.chars().all(|c| c.is_ascii_graphic()) => {
                return Err(Fatal::usage(
                    "$VELMD_TOKEN must be printable ASCII with no spaces, so it survives a \
                     header and a URL unchanged",
                ));
            }
            Some(_) => {}
        }
        Some(serve::Sidecar { watch_stdin: !seen.no_stdin_watch })
    } else {
        if seen.no_stdin_watch {
            return Err(Fatal::usage("--no-stdin-watch only means something with --sidecar"));
        }
        None
    };

    Ok(serve::Config {
        data,
        blobs,
        web: seen.web,
        addr,
        token,
        app_origins: seen.origins,
        // ⚠ Stated, never guessed — see `Config::behind_https`. Set it whenever a
        // TLS-terminating proxy sits in front, which is every internet deployment this
        // program documents.
        behind_https: seen.behind_https,
        create_folders,
        sidecar,
        parent_pid,
    })
}

/// Read `--name <value>`.
///
/// Hand-rolled rather than `clap`, following `vellum-app`'s `options.rs` and `build.py`:
/// this crate has six flags across three subcommands, and a dependency that parses them
/// would be larger than the parser.
fn flag(args: &[String], name: &str) -> anyhow::Result<PathBuf> {
    let at = args
        .iter()
        .position(|a| a == name)
        .ok_or_else(|| anyhow::anyhow!("missing {name} <PATH>"))?;
    let value = args.get(at + 1).ok_or_else(|| anyhow::anyhow!("{name} needs a path after it"))?;
    anyhow::ensure!(!value.starts_with("--"), "{name} needs a path after it, not {value:?}");
    Ok(PathBuf::from(value))
}
