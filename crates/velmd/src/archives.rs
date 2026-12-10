//! Miro backups (`.rtb`) kept on the server, so an import can recover a board's pictures.
//!
//! ```text
//! POST /api/v1/archives   application/octet-stream: one .rtb, at most 1 GiB
//!   -> {"id":"<blake3 hex>","boards":[{"name":"...","id":"<Miro board id>"|null}],"bytes":n}
//! GET  /api/v1/archives
//!   -> {"archives":[{"id","boards":[{"name","id"}],"bytes","added"}]}
//! ```
//!
//! A Miro clipboard payload names its pictures but does not carry them; the board's `.rtb`
//! backup does. The desktop attaches backups and the importer looks pictures up in them
//! (`vellum_import::ArchiveSet`). This is the same thing for a browser: the tab uploads a
//! backup once, and every later `POST /api/v1/import` and `/import/convert` resolves pictures
//! through every backup the server holds.
//!
//! `id` in a `boards` entry is the board's **API id** — the one a clipboard payload carries as
//! `boardId` — so a client can tell which backup a paste came from. `added` is seconds since
//! the epoch.
//!
//! # Where an archive goes
//!
//! Into the blob store, content-addressed like every picture: the upload is hashed as it
//! streams to disk and stored under its own BLAKE3, so the same backup uploaded twice is stored
//! once. `<boards>/archives.json` lists which blobs are archives, and what is in them.
//!
//! # 🛑 RULE ZERO
//!
//! Nothing here removes a file. A body that does not start like a ZIP archive is refused while
//! it streams, before anything is published (the blob store's staging file is its own to drop).
//! A body that is a ZIP but turns out not to be a Miro backup has already been stored by then,
//! and **stays** in the blob store — velmd removes no blob, so it is unreferenced disk until a
//! person clears it by hand. Only a caller holding the token can upload at all.

use std::collections::BTreeMap;
use std::io::{self, Read};
use std::net::TcpStream;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use vellum_import::rtb::{ArchiveSet, RtbArchive};
use vellum_store::{BlobStore, Hash};

use crate::serve::{Server, json_string, printable, respond};
use crate::sync::Refusal;

pub(crate) const PATH: &str = "/api/v1/archives";

/// The largest backup accepted. The reference backup is 110 MB; a gigabyte is room for the
/// largest board anybody has asked about, and it is refused from the `Content-Length` before a
/// byte is read.
pub const MAX_ARCHIVE: usize = 1024 * 1024 * 1024;

/// The list of archives, inside the boards folder.
const RECORD_FILE: &str = "archives.json";

/// How long an upload may take: a grace period plus a floor rate, capped. Loopback moves a
/// gigabyte in seconds; this is for a server reached over a slow link.
const GRACE: Duration = Duration::from_secs(30);
const FLOOR_BYTES_PER_SECOND: u64 = 128 * 1024;
const CEILING: Duration = Duration::from_secs(30 * 60);

/// A ZIP archive's first four bytes: a local file header.
const ZIP_MAGIC: [u8; 4] = *b"PK\x03\x04";

const NOT_A_ZIP: &str = "that is not a Miro backup (.rtb): it is not a ZIP archive\n";
const INCOMPLETE: &str = "that archive did not arrive\n";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Record {
    id: String,
    bytes: u64,
    boards: Vec<Named>,
    added: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Named {
    name: String,
    /// Miro's public board id (`BoardInfo::api_id`), the form a clipboard payload carries.
    /// `None` when the backup's internal id is not the numeric kind that form is made from —
    /// no backup seen so far, and then no payload can be matched to it, as on the desktop.
    id: Option<String>,
}

pub(crate) fn is_archives(path: &str) -> bool {
    path == PATH
}

/// The pre-body gate: `application/octet-stream` (the forgery defence `blobs.rs` explains),
/// then the length.
pub(crate) fn upload_length(headers: &BTreeMap<String, String>) -> Result<usize, Refusal> {
    if !crate::blobs::sent_as_bytes(headers) {
        return Err(Refusal { status: 415, message: "send application/octet-stream\n" });
    }
    crate::blobs::length_within(
        headers,
        MAX_ARCHIVE,
        "an archive upload needs a Content-Length\n",
        "that archive is larger than 1 GiB\n",
    )
}

fn deadline_for(length: usize) -> Duration {
    let declared = u64::try_from(length).unwrap_or(u64::MAX);
    (GRACE + Duration::from_secs(declared / FLOOR_BYTES_PER_SECOND)).min(CEILING)
}

/// The upload's body, read from what the head parser already took and then the socket, with
/// a deadline, refusing anything that does not start like a ZIP.
struct Body<'a> {
    stream: &'a TcpStream,
    already: &'a [u8],
    taken: usize,
    length: usize,
    began: Instant,
    deadline: Duration,
    head: Vec<u8>,
    not_a_zip: bool,
    incomplete: bool,
}

impl Read for Body<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.taken >= self.length {
            return Ok(0);
        }
        if self.began.elapsed() > self.deadline {
            self.incomplete = true;
            return Err(io::Error::new(io::ErrorKind::TimedOut, INCOMPLETE));
        }
        let want = (self.length - self.taken).min(buf.len());
        if want == 0 {
            return Ok(0);
        }
        let head = self.already.len().min(self.length);
        let read = if self.taken < head {
            let n = (head - self.taken).min(want);
            buf[..n].copy_from_slice(&self.already[self.taken..self.taken + n]);
            n
        } else {
            let mut source = self.stream;
            match source.read(&mut buf[..want]) {
                Ok(0) => {
                    self.incomplete = true;
                    return Err(io::Error::new(io::ErrorKind::UnexpectedEof, INCOMPLETE));
                }
                Ok(n) => n,
                Err(error) => {
                    self.incomplete = true;
                    return Err(error);
                }
            }
        };
        if self.head.len() < ZIP_MAGIC.len() {
            let need = ZIP_MAGIC.len() - self.head.len();
            self.head.extend_from_slice(&buf[..read.min(need)]);
            if !ZIP_MAGIC.starts_with(&self.head) {
                self.not_a_zip = true;
                return Err(io::Error::new(io::ErrorKind::InvalidData, NOT_A_ZIP));
            }
        }
        self.taken += read;
        if self.taken >= self.length && self.head.len() < ZIP_MAGIC.len() {
            // Shorter than a ZIP header can be.
            self.not_a_zip = true;
            return Err(io::Error::new(io::ErrorKind::InvalidData, NOT_A_ZIP));
        }
        Ok(read)
    }
}

/// `POST /api/v1/archives`.
pub(crate) fn upload(
    server: &Server,
    already: &[u8],
    length: usize,
    stream: &TcpStream,
) -> anyhow::Result<()> {
    let origin = server.origin();
    let store = BlobStore::open(&server.config.blobs)?;
    let mut body = Body {
        stream,
        already,
        taken: 0,
        length,
        began: Instant::now(),
        deadline: deadline_for(length),
        head: Vec::with_capacity(ZIP_MAGIC.len()),
        not_a_zip: false,
        incomplete: false,
    };
    let stored = store.put_reader(&mut body);
    let hash = match stored {
        Ok(hash) => hash,
        Err(_) if body.not_a_zip => {
            return respond(stream, 400, "text/plain", NOT_A_ZIP.as_bytes(), origin);
        }
        Err(_) if body.incomplete => {
            return respond(stream, 400, "text/plain", INCOMPLETE.as_bytes(), origin);
        }
        Err(error) => return Err(error.into()),
    };

    let archive = match RtbArchive::open(store.path_for(&hash)) {
        Ok(archive) => archive,
        Err(error) => {
            elog!(
                "velmd: archive {} is a ZIP but not a Miro backup ({}); it stays in the blob \
                 store, unreferenced, because velmd never removes a blob",
                hash.to_hex(),
                printable(&format!("{error:#}"))
            );
            let why =
                b"that is not a Miro backup (.rtb): it has no board.json and resources.json\n";
            return respond(stream, 400, "text/plain", why, origin);
        }
    };
    let record = Record {
        id: hash.to_hex(),
        bytes: u64::try_from(length).unwrap_or(u64::MAX),
        boards: vec![Named { name: archive.board.name.clone(), id: archive.board.api_id() }],
        added: SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs()),
    };
    remember(server, &record)?;
    let body = format!(
        "{{\"id\":{},\"boards\":[{}],\"bytes\":{}}}",
        json_string(&record.id),
        boards_json(&record.boards),
        record.bytes
    );
    respond(stream, 200, "application/json", body.as_bytes(), origin)
}

/// `GET /api/v1/archives`.
pub(crate) fn list(server: &Server, stream: &TcpStream) -> anyhow::Result<()> {
    let origin = server.origin();
    let records = {
        let _records =
            server.records.lock().map_err(|_| anyhow::anyhow!("records lock poisoned"))?;
        read_records(&server.config.data)
    };
    let rows: Vec<String> = records
        .iter()
        .map(|record| {
            format!(
                "{{\"id\":{},\"boards\":[{}],\"bytes\":{},\"added\":{}}}",
                json_string(&record.id),
                boards_json(&record.boards),
                record.bytes,
                record.added
            )
        })
        .collect();
    let body = format!("{{\"archives\":[{}]}}", rows.join(","));
    respond(stream, 200, "application/json", body.as_bytes(), origin)
}

/// Every archive the server holds, opened, for an import to look pictures up in. An archive
/// that will not open any more is skipped and logged rather than failing the import: pictures
/// from the others are still worth having.
pub(crate) fn archive_set(server: &Server) -> anyhow::Result<ArchiveSet> {
    let records = {
        let _records =
            server.records.lock().map_err(|_| anyhow::anyhow!("records lock poisoned"))?;
        read_records(&server.config.data)
    };
    let store = BlobStore::open(&server.config.blobs)?;
    let mut set = ArchiveSet::new();
    for record in records {
        let Ok(hash) = record.id.parse::<Hash>() else { continue };
        if let Err(error) = set.add(store.path_for(&hash)) {
            elog!(
                "velmd: archive {} could not be opened for an import: {}",
                printable(&record.id),
                printable(&format!("{error:#}"))
            );
        }
    }
    Ok(set)
}

fn boards_json(boards: &[Named]) -> String {
    boards
        .iter()
        .map(|board| {
            let id = board.id.as_deref().map_or_else(|| "null".to_owned(), json_string);
            format!("{{\"name\":{},\"id\":{id}}}", json_string(&board.name))
        })
        .collect::<Vec<_>>()
        .join(",")
}

/// The name of the board a clipboard payload's `boardId` names, when a held backup is of it:
/// `ArchiveSet::name_of`, answered from the list rather than by opening every archive.
pub(crate) fn name_of(server: &Server, api_id: &str) -> anyhow::Result<Option<String>> {
    let records = {
        let _records =
            server.records.lock().map_err(|_| anyhow::anyhow!("records lock poisoned"))?;
        read_records(&server.config.data)
    };
    Ok(records
        .into_iter()
        .flat_map(|record| record.boards)
        .find(|board| board.id.as_deref() == Some(api_id))
        .map(|board| board.name))
}

/// The list, or none of it — a damaged list costs the pictures, never the boards.
fn read_records(data: &Path) -> Vec<Record> {
    let Ok(bytes) = std::fs::read(data.join(RECORD_FILE)) else { return Vec::new() };
    serde_json::from_slice(&bytes).unwrap_or_else(|error| {
        elog!("velmd: {} could not be read: {}", RECORD_FILE, printable(&error.to_string()));
        Vec::new()
    })
}

/// Adds `record` to the list, replacing an entry for the same archive.
fn remember(server: &Server, record: &Record) -> anyhow::Result<()> {
    let _records = server.records.lock().map_err(|_| anyhow::anyhow!("records lock poisoned"))?;
    let data = &server.config.data;
    let mut records = read_records(data);
    records.retain(|known| known.id != record.id);
    records.push(record.clone());
    let bytes = serde_json::to_vec_pretty(&records)?;
    // RULE ZERO: the boards folder joined to the constant `archives.json` — this server's own
    // list of which blobs are archives, never a board, and no part of the path comes from the
    // request. A torn write loses the list, not an archive: every archive is still a blob, and
    // re-uploading one finds it already stored.
    std::fs::write(data.join(RECORD_FILE), bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_upload_needs_bytes_and_a_length_within_a_gigabyte() {
        let headers = |ty: &str, len: &str| {
            BTreeMap::from([
                ("content-type".to_owned(), ty.to_owned()),
                ("content-length".to_owned(), len.to_owned()),
            ])
        };
        assert_eq!(
            upload_length(&headers("application/octet-stream", "110000000")).unwrap(),
            110_000_000
        );
        assert_eq!(upload_length(&headers("application/json", "10")).unwrap_err().status, 415);
        let too_big = (MAX_ARCHIVE as u64 + 1).to_string();
        assert_eq!(
            upload_length(&headers("application/octet-stream", &too_big)).unwrap_err().status,
            413
        );
    }

    #[test]
    fn a_slow_link_gets_time_and_a_fast_one_is_not_waited_for() {
        assert_eq!(deadline_for(0), GRACE);
        assert!(deadline_for(110_000_000) > Duration::from_secs(600));
        assert_eq!(deadline_for(MAX_ARCHIVE), CEILING);
    }
}
