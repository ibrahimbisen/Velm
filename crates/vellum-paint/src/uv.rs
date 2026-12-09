//! A crop of a texture, in normalised coordinates.

/// A crop of a texture, in normalised coordinates.
///
/// The whole point of expressing a crop this way: changing it rewrites four floats in
/// an instance and uploads nothing, so cropping an image is free at any size.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UvRect {
    pub min: [f32; 2],
    pub max: [f32; 2],
}

impl UvRect {
    pub const FULL: Self = Self { min: [0.0, 0.0], max: [1.0, 1.0] };

    pub fn new(min: [f32; 2], max: [f32; 2]) -> Self {
        Self { min, max }
    }

    /// From a pixel rect within an image of `size` texels.
    pub fn from_pixels(x: u32, y: u32, width: u32, height: u32, size: (u32, u32)) -> Self {
        let (w, h) = (size.0.max(1) as f32, size.1.max(1) as f32);
        Self {
            min: [x as f32 / w, y as f32 / h],
            max: [(x + width) as f32 / w, (y + height) as f32 / h],
        }
    }

    /// `[min.x, min.y, max.x, max.y]`, the order an image instance stores it in.
    ///
    /// `pub` rather than the `pub(crate)` it was inside `vellum-render`, because the renderer
    /// that packs it is now another crate.
    pub fn packed(self) -> [f32; 4] {
        [self.min[0], self.min[1], self.max[0], self.max[1]]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_uv_rect_from_pixels_covers_the_named_region() {
        let crop = UvRect::from_pixels(50, 25, 50, 25, (100, 50));
        assert_eq!(crop.min, [0.5, 0.5]);
        assert_eq!(crop.max, [1.0, 1.0]);
        assert_eq!(UvRect::FULL.packed(), [0.0, 0.0, 1.0, 1.0]);
        // A zero-sized image must not divide by zero.
        assert!(UvRect::from_pixels(0, 0, 1, 1, (0, 0)).max[0].is_finite());
    }
}
