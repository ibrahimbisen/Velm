//! The clipboard between board tabs (`src/arrange/carry.rs`), tested natively.
//!
//! `vellum-web` is `#![cfg(target_arch = "wasm32")]`, so nothing inside the crate is compiled
//! by `cargo test`. `carry.rs` needs no browser — a `Board` and `vellum_io::paste` — so this
//! file compiles that very file, by path, into a native test binary, as `tools_logic.rs` does
//! for the tool layer. Its own `#[cfg(test)] mod tests` run here.

#![allow(dead_code)]

#[path = "../src/arrange/carry.rs"]
mod carry;
