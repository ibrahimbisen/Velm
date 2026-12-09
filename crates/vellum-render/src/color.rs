//! Colour, in the one form every instance struct carries.
//!
//! Straight (non-premultiplied) RGBA, in the surface's colour space. The type lives in
//! `vellum-paint` now, with its tests, so the projection, the canvas palette and `velmd`'s
//! board export can name a colour without linking wgpu. It is re-exported here and from the
//! crate root, so `crate::color::Rgba` and `vellum_render::Rgba` are still the one type.
//!
//! The shaders premultiply on output — see `shaders/common.wgsl` — so nothing outside
//! WGSL ever has to reason about premultiplied arithmetic.

pub use vellum_paint::Rgba;
