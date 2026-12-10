//! The tool layer's pure decisions, tested natively.
//!
//! `vellum-web` is `#![cfg(target_arch = "wasm32")]`, so nothing inside the crate is ever
//! compiled by `cargo test`. The tool layer's decisions were therefore written as modules
//! that need no browser — `src/tools/*.rs` — and this file compiles those very files, by
//! path, into a native test binary. Their own `#[cfg(test)] mod tests` run here.
//!
//! The layout mirrors the crate's, so a module's `super::snap` resolves to the same module in
//! both: `vellum_project::snap`, the desktop's own snapping.

// Every function is exercised by the wasm build; a native binary that only runs the tests
// would otherwise report the ones the tests do not call.
#![allow(dead_code)]

/// The desktop's snapping, which `src/tools/snapping.rs` reaches as `super::snap` (the
/// same re-export `tools.rs` makes). Its own tests run in `vellum-project`.
use vellum_project::snap;

#[path = "../src/tools/blink.rs"]
mod blink;

#[path = "../src/tools/catalogue.rs"]
mod catalogue;

#[path = "../src/tools/cursor.rs"]
mod cursor;

#[path = "../src/tools/erase.rs"]
mod erase;

#[path = "../src/tools/pen.rs"]
mod pen;

#[path = "../src/tools/place.rs"]
mod place;

#[path = "../src/tools/snapping.rs"]
mod snapping;

#[path = "../src/tools/undo.rs"]
mod undo;

#[path = "../src/tools/wire.rs"]
mod wire;
