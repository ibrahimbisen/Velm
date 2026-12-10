//! A board nobody is looking at gives its GPU memory back (REV-VOBC 23:10).
//!
//! # What a board holds
//!
//! Most of a board's GPU memory is sized by its canvas, not by what is on it: the canvas's own
//! buffers, which the browser keeps two or three of, each the canvas's size in pixels, and the
//! 4x multisampled target the board pass draws into, four samples a pixel. REV-VOBC measured one
//! 1100×740 canvas at 2x in OBC's Electron app: 51 MiB of the first and about 52 MB of the
//! second, against a few MiB for everything else on a board of twelve notes. Then come the glyph
//! pages (a few MiB, at most 20) and the pictures (up to the texture budget, 256 MiB).
//!
//! # What it gives back, and when
//!
//! - **Resting**, [`REST_AFTER_MS`] after the board is hidden: the canvas is configured at 1×1
//!   (which sets its size, so the browser frees the old buffers), and the multisampled target
//!   and the glyph pages are destroyed. All three come back in the first frame after the board
//!   is shown, before anything is drawn: one `configure`, one texture, and glyph pages filled
//!   again from the bitmaps the text engine still holds. That is well under a frame's time.
//! - **Asleep**, [`SLEEP_AFTER_MS`] after it is hidden: the pictures go too. They come back as
//!   they are drawn: fetched again (the browser has them cached) and decoded, a few a frame. So a
//!   board with many pictures fills in over a moment after it is shown, which is why only a
//!   board left alone for a while gives them up.
//!
//! The grace before resting is so a quick look at another tab and back costs nothing.
//!
//! ⚠ **Destroyed, never just dropped.** On the web a texture whose handle is dropped stays on
//! the GPU until the page's garbage collector reaches the handle, and a page sitting idle in a
//! hidden tab may never collect. `destroy` frees it once the GPU is done with it.
//!
//! What a board holds in its own memory stays: its layouts, its words, the glyph bitmaps. A wasm
//! module's memory never shrinks, so freeing those would give nothing back to the computer.
//!
//! # Hidden
//!
//! A board is hidden when its host says so (`velm:visibility`, which `viewer.js` hands to
//! [`crate::set_paused`]; the library page says the same to a board tab behind another one) or
//! when the page itself is (`document.hidden`: a minimised window, a browser tab in the
//! background).
//!
//! # Shown again
//!
//! The first frame is drawn at once, in the same task that learns the board is shown, rather
//! than at the next animation frame: the host shows the tab and says so in one go, so the frame
//! usually reaches the screen with the tab. While it rests the canvas is hidden (CSS), so if the
//! screen is updated between the two, what shows for that moment is the page's board colour, not
//! a 1×1 canvas stretched over the window, which an opaque canvas shows as black.

use std::cell::{Cell, RefCell};

use wasm_bindgen::JsCast;
use wasm_bindgen::prelude::*;

/// How long a board is hidden before it rests.
pub const REST_AFTER_MS: i32 = 2_000;

/// How long a board is hidden before it sleeps, its pictures given back as well.
pub const SLEEP_AFTER_MS: i32 = 60_000;

/// How soon a step that had to wait is tried again: the board was in use, or an export was
/// drawing with pictures it uploaded.
const AGAIN_AFTER_MS: i32 = 1_000;

/// How much of its GPU memory a board has given back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Rest {
    /// Everything it draws with is there.
    Awake,
    /// The canvas is 1×1; the multisampled target and the glyph pages are gone.
    Resting,
    /// Resting, and the pictures are gone too.
    Asleep,
}

impl Rest {
    fn name(self) -> &'static str {
        match self {
            Self::Awake => "awake",
            Self::Resting => "resting",
            Self::Asleep => "asleep",
        }
    }
}

thread_local! {
    /// The `setTimeout`s that will rest and then sleep the board, while it is hidden.
    static TIMERS: RefCell<Vec<i32>> = const { RefCell::new(Vec::new()) };
    /// [`REST_AFTER_MS`] and [`SLEEP_AFTER_MS`], unless a test set its own
    /// ([`set_rest_delays`]).
    static DELAYS: Cell<(i32, i32)> = const { Cell::new((REST_AFTER_MS, SLEEP_AFTER_MS)) };
    /// Whether the `visibilitychange` listener is on.
    static LISTENING: Cell<bool> = const { Cell::new(false) };
    /// Whether the board is not [`Rest::Awake`], for [`crate::size_of`], which is called with the
    /// viewer not to hand: a resting canvas stays 1×1 until the board wakes.
    static RESTING: Cell<bool> = const { Cell::new(false) };
}

/// Whether the board has given its canvas back (any [`Rest`] but [`Rest::Awake`]).
pub fn resting() -> bool {
    RESTING.with(Cell::get)
}

/// Whether nobody can see the board: its host has it hidden, or the page is hidden.
pub fn hidden() -> bool {
    crate::PAUSED.with(Cell::get) || page_hidden()
}

fn page_hidden() -> bool {
    web_sys::window()
        .and_then(|window| window.document())
        .is_some_and(|document| document.hidden())
}

/// Called when whether the board can be seen may have changed: [`crate::set_paused`], the
/// page's `visibilitychange`, and once when the board has booted. A hidden board starts its
/// two timers, counted from when it was first hidden (hearing so again restarts nothing); a
/// board that can be seen again is drawn at once, which wakes it.
pub fn follow() {
    if hidden() {
        if TIMERS.with(|timers| timers.borrow().is_empty()) {
            arm();
        }
        return;
    }
    cancel();
    crate::VIEWER.with(|slot| {
        if let Some(viewer) = slot.borrow().as_ref()
            && viewer
                .try_borrow()
                .is_ok_and(|viewer| viewer.rest != Rest::Awake)
        {
            crate::draw_now(viewer);
        }
    });
}

/// Listens for the page being hidden and shown, once. Called by `boot` when the board is in
/// place, which is also when a board started hidden first starts its timers.
pub fn attach() {
    if !LISTENING.with(Cell::get)
        && let Some(document) = web_sys::window().and_then(|window| window.document())
    {
        let handler = Closure::<dyn FnMut()>::new(follow);
        if document
            .add_event_listener_with_callback("visibilitychange", handler.as_ref().unchecked_ref())
            .is_ok()
        {
            LISTENING.with(|cell| cell.set(true));
        }
        // For the life of the page, which is the board's.
        handler.forget();
    }
    // Timers started while the board was still booting found no board to rest: hidden, it
    // counts from now.
    cancel();
    follow();
}

/// Starts the timers that rest and then sleep the board.
fn arm() {
    let (rest, sleep) = DELAYS.with(Cell::get);
    at(Rest::Resting, rest);
    at(Rest::Asleep, sleep);
}

/// One timer: `level` in `after` milliseconds, unless [`cancel`]led first.
fn at(level: Rest, after: i32) {
    let Some(window) = web_sys::window() else {
        return;
    };
    let fire = Closure::<dyn FnMut()>::once(move || settle(level));
    if let Ok(timer) = window
        .set_timeout_with_callback_and_timeout_and_arguments_0(fire.as_ref().unchecked_ref(), after)
    {
        TIMERS.with(|timers| timers.borrow_mut().push(timer));
    }
    // Handed to the browser, which calls it once. A cancelled timer's closure is never called
    // and stays allocated, a few bytes for each time the board is hidden.
    fire.forget();
}

/// Stops the timers, if they are running.
fn cancel() {
    let timers = TIMERS.with(|timers| std::mem::take(&mut *timers.borrow_mut()));
    if let Some(window) = web_sys::window() {
        for timer in timers {
            window.clear_timeout_with_handle(timer);
        }
    }
}

/// A timer fired: the board gives back what `level` says, if it is still hidden.
///
/// Tried again a moment later when it cannot be done now: the board is in use, or, for
/// [`Rest::Asleep`], a PNG export is drawing with pictures it uploaded, which would be gone from
/// the tiles it has still to draw.
fn settle(level: Rest) {
    if !hidden() {
        return;
    }
    if level == Rest::Asleep && crate::download::holds_pictures() {
        at(level, AGAIN_AFTER_MS);
        return;
    }
    let settled = crate::VIEWER.with(|slot| {
        let Some(viewer) = slot.borrow().as_ref().map(std::rc::Rc::clone) else {
            return true;
        };
        let Ok(mut viewer) = viewer.try_borrow_mut() else {
            return false;
        };
        viewer.rest_to(level);
        true
    });
    if !settled {
        at(level, AGAIN_AFTER_MS);
    }
}

/// The canvas, shown or hidden. Hidden while the board rests (module docs, *Shown again*).
pub fn show_canvas(shown: bool) {
    crate::CANVAS.with(|slot| {
        if let Some(canvas) = slot.borrow().as_ref() {
            let style = canvas.style();
            let _ = if shown {
                style.remove_property("visibility").map(|_| ())
            } else {
                style.set_property("visibility", "hidden")
            };
        }
    });
}

impl crate::Viewer {
    /// Gives back what `level` says and the board still holds. A board already at `level` or
    /// deeper is left as it is.
    pub(crate) fn rest_to(&mut self, level: Rest) {
        if level <= self.rest {
            return;
        }
        if self.rest == Rest::Awake {
            show_canvas(false);
            self.canvas_hidden = true;
            RESTING.with(|cell| cell.set(true));
            self.msaa.destroy();
            self.msaa = crate::Msaa::new(&self.device, self.config.format, 1, 1);
            let mut tiny = self.config.clone();
            tiny.width = 1;
            tiny.height = 1;
            // `configure` sets the canvas to the size it is given, and the browser lets the
            // old buffers go with the old size.
            self.surface.configure(&self.device, &tiny);
            self.renderer.atlas_mut().release();
        }
        if level == Rest::Asleep {
            self.renderer.textures_mut().clear();
            self.images.forget_all();
        }
        log::info!("velm: hidden, so {} (GPU memory given back)", level.name());
        self.rest = level;
    }

    /// Brings back what resting gave up, at the canvas's size now, when the board is drawn
    /// again. The glyph pages fill again as the frame asks for its glyphs, and each picture
    /// comes back when it is next drawn.
    pub(crate) fn wake(&mut self) {
        if self.rest == Rest::Awake {
            return;
        }
        // Measured again: the window may have changed size, or screens, while it was hidden.
        // Awake first, so `size_of` sizes the canvas again.
        self.rest = Rest::Awake;
        RESTING.with(|cell| cell.set(false));
        if let Some(canvas) = crate::CANVAS.with(|slot| slot.borrow().clone())
            && let Some(window) = web_sys::window()
        {
            let (width, height) = crate::size_of(&canvas, &window);
            self.config.width = width;
            self.config.height = height;
            self.camera.set_viewport(vellum_scene::ScreenSize::new(
                f64::from(width),
                f64::from(height),
            ));
        }
        self.surface.configure(&self.device, &self.config);
        self.msaa.destroy();
        self.msaa = crate::Msaa::new(
            &self.device,
            self.config.format,
            self.config.width,
            self.config.height,
        );
        log::info!("velm: shown again, so awake");
    }
}

/// What the board holds on the GPU, as JSON, for a test: how rested it is, its canvas and
/// multisampled target in pixels, its glyph pages and its pictures.
///
/// `{"rest":"awake","canvas":[2200,1480],"msaa":[2200,1480],"glyphPages":[1,0],"pictures":3,"pictureBytes":…}`
#[wasm_bindgen]
pub fn gpu_report() -> String {
    crate::VIEWER.with(|slot| {
        let Some(viewer) = slot.borrow().as_ref().map(std::rc::Rc::clone) else {
            return r#"{"rest":"none"}"#.to_owned();
        };
        let Ok(viewer) = viewer.try_borrow() else {
            return r#"{"rest":"busy"}"#.to_owned();
        };
        let canvas = crate::CANVAS.with(|slot| {
            slot.borrow()
                .as_ref()
                .map(|canvas| (canvas.width(), canvas.height()))
        });
        let atlas = viewer.renderer.atlas();
        let textures = viewer.renderer.textures();
        serde_json::json!({
            "rest": viewer.rest.name(),
            "canvas": canvas.map(|(w, h)| [w, h]),
            "msaa": [viewer.msaa.width, viewer.msaa.height],
            "glyphPages": [
                atlas.pages(vellum_render::AtlasKind::Coverage),
                atlas.pages(vellum_render::AtlasKind::Color),
            ],
            "pictures": textures.len(),
            "pictureBytes": textures.resident_bytes(),
        })
        .to_string()
    })
}

/// Sets how long a hidden board waits before it rests and before it sleeps, in milliseconds,
/// for a test that cannot wait a minute; and answers whether it took them. Each must be at
/// least 0 and at most an hour, and sleeping no sooner than resting. Applies from the next
/// time the board is hidden.
#[wasm_bindgen]
pub fn set_rest_delays(rest_ms: i32, sleep_ms: i32) -> bool {
    const HOUR: i32 = 3_600_000;
    let fine = (0..=HOUR).contains(&rest_ms) && (rest_ms..=HOUR).contains(&sleep_ms);
    if fine {
        DELAYS.with(|cell| cell.set((rest_ms, sleep_ms)));
    }
    fine
}
