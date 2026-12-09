//! The two paint values every layer of Velm shares: a colour and a texture crop.
//!
//! Both used to live in `vellum-render`, which is the one crate that turns plain data into GPU
//! resources and therefore links wgpu. Everything above it that only needed to *name* a colour
//! — the projection, the canvas palette, the exporter's adapter in `vellum-project` — had to
//! link the whole graphics stack to do so, and `velmd`, which exports boards through that
//! adapter, runs on servers with no GPU at all.
//!
//! So the values moved down and `vellum-render` re-exports them under their old paths
//! (`vellum_render::Rgba`, `vellum_render::UvRect`, and its own `color` and `texture`
//! modules). There is one `Rgba` and one `UvRect` in the workspace; a second copy would be a
//! type the renderer refuses for no reason anybody could see.

mod color;
mod uv;

pub use color::Rgba;
pub use uv::UvRect;
