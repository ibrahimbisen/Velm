//! Moving a board in and out of a front end, and back in time.
//!
//! Five decisions both front ends need and neither should make on its own, because each is
//! one a person notices when the two disagree:
//!
//! - [`restore`] — putting a board back the way a restore point has it, **as new edits**, so
//!   the history that led here is kept, the restore is one undo step, and a peer that never
//!   saw the old version still converges on the restored one.
//! - [`sheet`] — the desktop's spreadsheet export, row for row.
//! - [`paste`] — copying one board's items into another: the id remapping a paste needs, and
//!   where the copy lands.
//! - [`tiles`] — cutting a raster export into tiles a GPU can allocate, under the desktop's
//!   own size caps, without letterboxing or stretching anything.
//! - [`media`] — what kind of picture a blob is, read from its bytes, for an export that has
//!   to name it.
//! - [`fonts`] — a generic fallback after the one family an exported SVG names, so its text is
//!   never drawn in Times where that face is missing.
//!
//! Nothing here opens a window, a socket, a GPU or a file. That is what lets the browser
//! client, whose own crate can hold no runnable test, have these tested at all.

pub mod fonts;
pub mod media;
pub mod paste;
pub mod restore;
pub mod sheet;
pub mod tiles;
