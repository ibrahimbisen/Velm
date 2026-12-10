//! Velm in a browser tab.
//!
//! # What this is, and deliberately is not
//!
//! It fetches a board's Loro snapshot over HTTP, projects it into a scene, draws what the
//! camera can see through WebGPU, and — since the user asked for it having been told the
//! risk — **edits it**: select, move, delete, undo, restyle, reorder, search.
//!
//! # ⚠ Why editing is safe here, and what makes it so
//!
//! This module's header said *"a read-only viewer … nothing here can change a board, and
//! that is a safety property"* for as long as that was true. It is not the sentence that
//! kept boards safe; **the sentence was standing in for a mechanism, and the mechanism is
//! now built**:
//!
//! - **Every edit pushes on the frame it happens** — no batching, no timer, no Save button.
//!   `crate::push` and `after_edit` are where that is enforced.
//! - **The board of record is the server's.** `velmd` runs real SQLite and flushes; this tab
//!   holds a working copy.
//! - **`velmd` takes a labelled restore point** before the first change any board ever
//!   receives from the web, and a labelled point is pruned by nothing.
//! - **A Loro update merges.** It cannot remove what it did not add, so a bad tab cannot
//!   subtract from a board.
//! - `pagehide` flushes the tail through `sendBeacon` — best effort, and stated as such.
//!
//! So the worst case is **losing the last unacknowledged window, never a corrupted board**.
//! The original fear was exact and remains the thing to design against: a browser can kill a
//! background tab with no warning and no chance to flush, and a client holding the only
//! recent copy of an irreplaceable board is what must not exist. It does not, because the
//! only copy is on the server within a frame of every edit.
//!
//! A board served as a static `board.bin` has no server, so `can_edit` answers `"no"` and the
//! page draws no editing interface at all — an interface whose effects would live and die in
//! the tab is a promise this client must not make.
//!
//! # Why there is no SQLite here
//!
//! The server runs `vellum-store` natively and unchanged. All this needs from the document
//! layer is [`vellum_doc::Board::from_bytes`] — one pure function over a byte slice. That is
//! the single decision that makes a browser client tractable at all; every plan that puts
//! the database in the tab spends months reimplementing storage that already works.
//!
//! # Two things the browser forces that native did not
//!
//! **Adapter and device are `async`.** `vellum-app` wraps both in `pollster::block_on`, which
//! cannot exist here — blocking the browser's main thread is not slow, it is impossible. So
//! startup is a future, and nothing renders until it resolves.
//!
//! **`Instant::now()` panics on `wasm32-unknown-unknown`.** `web-time` provides it against
//! `performance.now()`. Native Velm hit the same wall and solved it the same way.

#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;
use std::rc::Rc;

use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;

use vellum_doc::Board;
use vellum_project::project::Projection;
use vellum_render::{DrawList, Renderer, Rgba, View};
use vellum_scene::{Camera, ScreenSize, SceneItem};

/// How much slack a fitted board leaves around itself, as a fraction of its own extent.
///
/// The same 0.02 `vellum_app::FIT_MARGIN` uses. Duplicated rather than imported because
/// `vellum-app` does not compile for this target at all — and two bytes of constant is a
/// better dependency than a crate with SQLite and a native menu bar in it.
/// How thick a selection ring is drawn, in **device pixels**.
///
/// One, and it is its own number rather than shared with anything else for the reason the
/// desktop's `SELECTION_RING_WIDTH` is: it was two, tuned against every other gesture's
/// stroke, and the user photographed a board with everything selected — *"the border on the
/// selected items are too thick"*. A ring holds its device width while the item under it
/// shrinks with the zoom, so at a fitted camera two pixels is a band around a small item
/// rather than an outline on it. The complaint is about the ratio, and the ratio is only
/// reachable through this one number.
const SELECTION_RING_WIDTH: f64 = 1.0;

const FIT_MARGIN: f64 = 0.02;

mod badges;
mod board;
mod card;
mod caret;
mod clip;
mod download;
mod edit;
mod find;
// QA-12: an export's words, before it is written (faces asked for and waited on, a PDF's
// pictured lines). Pure, so `tests/export_glyphs.rs` builds it natively.
mod glyphs;
mod live;
mod push;
mod style;
mod widgets;
mod images;
mod pictures;
mod layout;
mod input;
mod handles;
mod shapes;
mod strokes;
mod rest;
mod text;
/// Public so its hooks (`on_canvas`, `legible`) are API for the sibling layers that adopt them,
/// rather than dead code until each one does. Pure: `tests/theme_mode.rs` runs it natively.
pub mod theme_mode;
mod tools;
/// VP-ARRANGE's Arrange menu, Zoom to selection and the clipboard between board tabs
/// (`web/arrange.js`), over `vellum_project::arrange`.
mod arrange;
/// Zoom as a person reads it and a fit clear of the islands. Pure: `tests/view.rs` runs it.
mod view;
/// Auto-fitted text keeps its words whole. Pure: `tests/words.rs` runs it.
mod words;
/// VP-VIEW's minimap, camera moves, presentation and version exports (`web/board-extras.js`).
mod navigate;

/// Everything a frame needs, once startup has resolved.
struct Viewer {
    device: wgpu::Device,
    queue: wgpu::Queue,
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    renderer: Renderer,
    /// The 4x multisampled colour attachment the board is drawn into, resolved to the canvas.
    ///
    /// Not optional. `vellum-render` builds every board pipeline at
    /// [`vellum_render::BOARD_SAMPLES`], and WebGPU rejects a pipeline whose sample count
    /// does not match the pass -- which is exactly how this was found: the GPU refused
    /// `vellum-quad` against a single-sampled pass and the board drew nothing at all.
    /// 1×1 while the board rests ([`rest`]).
    msaa: Msaa,
    /// How much of its GPU memory the board has given back while hidden ([`rest`]).
    rest: rest::Rest,
    /// Whether resting hid the canvas, which the next frame that reaches it shows again.
    canvas_hidden: bool,
    /// The document itself, kept rather than dropped after the first projection.
    ///
    /// ⚠ It used to be dropped: `boot` parsed the snapshot, built the projection and let the
    /// `Board` go, because nothing downstream needed it. **Sync is what needs it** —
    /// `Board::apply` is the only way an update from the server becomes a change on screen,
    /// and `version()` is what tells the server what this tab already has. A projection is
    /// derived state and cannot answer either question.
    board: Board,
    projection: Projection,
    camera: Camera,
    clear: Rgba,
    /// The board's own colour and pattern, read once from the document.
    ///
    /// ⚠ The desktop app prefers a **global** pattern and grid colour from its library
    /// sidecar, per the user's own instruction that the grid apply to every board. A browser
    /// has no sidecar, so it draws this — which is exactly the fallback the desktop app uses
    /// when no global choice has been made, so the two agree by default.
    background: vellum_doc::Background,
    text: text::TextLayer,
    images: images::ImageLayer,
    shapes: shapes::ShapeLayer,
    strokes: strokes::StrokeLayer,
    /// Tables, charts, mind maps and kanban boards. Without it all four draw as one flat
    /// coloured box, which is what a browser showed where the desktop app showed a table.
    widgets: widgets::WidgetLayer,
    /// The ↗ on a link card and the ▶ on a video card. Stateless.
    badges: badges::BadgeLayer,
    /// The poll loop that keeps this board in step with the server, or `None` for a static
    /// `board.bin` with no server behind it. Driven by its own timer, not by the frame loop —
    /// `requestAnimationFrame` stops when a tab is hidden, and a board that silently stops
    /// keeping up while you look at something else is the report this exists to prevent.
    live: Option<live::Live>,
    /// The send half. `None` for a static `board.bin` with no server, exactly as `live` is —
    /// a page with nowhere to push to is not a page that refuses to edit, it is a page that
    /// never had a server, and that falls out of the parse rather than a flag.
    push: Option<push::Pusher>,
    /// Selection, the in-flight gesture, and what a release asks the document to do.
    edit: edit::EditState,
    /// The board's own words, indexed on demand.
    finder: find::Finder,
    /// The armed tool and the create gesture in flight.
    tools: tools::ToolState,
    /// Resize and rotate grips, and the transform one of them is driving.
    handles: handles::Handles,
    /// The on-canvas caret, when a text session is open.
    caret: caret::CaretState,
}

thread_local! {
    static VIEWER: RefCell<Option<Rc<RefCell<Viewer>>>> = const { RefCell::new(None) };
    /// Whether this board has a server behind it, and so can be edited.
    ///
    /// ⚠ **Separate from `VIEWER` on purpose.** It is settled at boot and never changes, so
    /// answering it from the viewer meant a question with a permanent answer was gated behind
    /// a borrow the frame loop holds most of the time — and the page, asking once, drew no
    /// editing interface at all on a board that was perfectly editable. `None` is the window
    /// before boot finishes and is the only honest "not yet".
    static EDITABLE: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    /// Where `boot` has got to, for [`boot_status`]. Its own cell for `EDITABLE`'s reason: the
    /// page asks while the frame loop holds the viewer, and the answer must not be a coin flip.
    static BOOT: RefCell<BootState> = const { RefCell::new(BootState::Starting) };
    /// Whether the page asked the frame loop to stand still — a board tab nobody is looking at.
    static PAUSED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Whether a `requestAnimationFrame` callback is outstanding, so un-pausing re-arms the loop
    /// exactly once rather than starting a second one beside it.
    static LOOPING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// The origin [`report`] echoes to: the API's, when the board came from an absolute URL.
    static REPORT_ORIGIN: RefCell<String> = const { RefCell::new(String::new()) };
    /// How far the floating islands reach in from the canvas's edges, in CSS pixels: a fit
    /// keeps the board inside that. Set by the page ([`set_fit_inset`]) before [`start`], so the
    /// first fit already uses it; its own cell because it must outlive, and precede, a viewer.
    static FIT_INSET: std::cell::Cell<f64> =
        const { std::cell::Cell::new(view::DEFAULT_FIT_INSET) };
    /// The board's canvas, once `boot` has found it: the frame loop re-sizes it when the
    /// page's device-pixel ratio changes without a `resize` event ([`follow_density`]).
    static CANVAS: RefCell<Option<web_sys::HtmlCanvasElement>> = const { RefCell::new(None) };
    /// Device pixels per CSS pixel the canvas was last sized at, by [`size_of`].
    static CANVAS_RATIO: std::cell::Cell<f64> = const { std::cell::Cell::new(1.0) };
    /// The ratio the camera's zoom was last expressed for. Differs from `CANVAS_RATIO` for the
    /// one frame between a re-size and [`follow_density`] rescaling the zoom to match.
    static CAMERA_RATIO: std::cell::Cell<f64> = const { std::cell::Cell::new(1.0) };
    /// The locale the page gave ([`velm_set_locale`]) and how many times it changed: the text
    /// layer applies a newer one at its next frame. Empty until the page says, and then the
    /// browser's own language is used ([`locale_wanted`]). Its own cell, like `FIT_INSET`:
    /// it is set before [`start`] and outlives any one viewer.
    static LOCALE: RefCell<(u32, String)> = const { RefCell::new((0, String::new())) };
}

/// The locale tag Han is read by, and its generation: what the page gave, else the browser's
/// `navigator.language`, else nothing (which reads as Chinese, the engine's default).
pub(crate) fn locale_wanted() -> (u32, String) {
    let (generation, said) = LOCALE.with(|cell| cell.borrow().clone());
    if !said.is_empty() {
        return (generation, said);
    }
    let browser = web_sys::window().and_then(|window| window.navigator().language());
    (generation, browser.unwrap_or_default())
}

/// Device pixels per CSS pixel of the canvas as it is sized now: what turns the camera's
/// device-pixel zoom into the zoom a person reads, and a CSS-pixel inset into device pixels.
fn device_ratio() -> f64 {
    CANVAS_RATIO.with(std::cell::Cell::get)
}

/// Keep the canvas, and the zoom a person reads, through a change of device-pixel ratio.
///
/// A ratio that changes with no change of size — a window dragged to a screen of another
/// density, a page zoomed inside a frame that keeps its box — fires no `resize`, so the canvas
/// kept its old backing size: soft on the denser screen, and every CSS-pixel figure converted
/// with a ratio the canvas did not have. So the frame asks, once, which is one property read.
///
/// And whichever way the canvas was re-sized — here, or `input.rs` on a `resize` — the camera's
/// zoom is rescaled by the change, so the board keeps the size it had on the page, as every
/// other thing on the page does, rather than halving the moment the window reaches a Retina
/// screen.
fn follow_density(viewer: &RefCell<Viewer>) {
    let Some(window) = web_sys::window() else { return };
    let wanted = view::device_ratio(window.device_pixel_ratio());
    if wanted != CANVAS_RATIO.with(std::cell::Cell::get)
        && let Some(canvas) = CANVAS.with(|slot| slot.borrow().clone())
    {
        let (width, height) = size_of(&canvas, &window);
        if let Ok(mut viewer) = viewer.try_borrow_mut() {
            viewer.resize(width, height);
        }
    }
    let now = CANVAS_RATIO.with(std::cell::Cell::get);
    let before = CAMERA_RATIO.with(std::cell::Cell::get);
    if now != before
        && let Ok(mut viewer) = viewer.try_borrow_mut()
    {
        let size = viewer.camera.viewport();
        let middle = vellum_scene::ScreenPoint::new(size.width / 2.0, size.height / 2.0);
        let zoom = viewer.camera.zoom() * now / before;
        viewer.camera.set_zoom_about(zoom, middle);
        CAMERA_RATIO.with(|cell| cell.set(now));
    }
}

/// Frame `rect` the way every fit in the tab does: inside the canvas less the islands' reach,
/// with the desktop's `FIT_MARGIN` around it.
fn fit_view(camera: &mut Camera, rect: vellum_scene::WorldRect) {
    let inset = FIT_INSET.with(std::cell::Cell::get) * device_ratio();
    view::fit(camera, rect, inset, FIT_MARGIN);
}

/// How far the page's floating islands reach in from each edge of the canvas, in CSS pixels.
///
/// Every fit — the board opening, the fit button and `0`, a search result — keeps the board
/// inside the canvas less this on every side, so no edge of it opens under the tool column or
/// an island. `web/viewer.js` measures it from `tokens.css` and calls this before [`start`].
/// Answers `false`, and keeps the previous value, for a number a fit cannot use; values above
/// `view::MAX_FIT_INSET` are capped there.
#[wasm_bindgen]
pub fn set_fit_inset(css_pixels: f64) -> bool {
    match view::clean_inset(css_pixels) {
        Some(inset) => {
            FIT_INSET.with(|cell| cell.set(inset));
            true
        }
        None => false,
    }
}

/// How far `boot` got. `Failed` carries a code the page can act on and a sentence it can show.
#[derive(Clone, Debug)]
enum BootState {
    Starting,
    Ready,
    Failed { code: &'static str, message: String },
}

/// A boot failure, with the code `docs/embed/protocol.md` names for it.
///
/// `From<String>` makes every existing `?` on a plain message an `internal` failure, so only
/// the steps whose failure the host can explain differently carry a code of their own.
struct BootError {
    code: &'static str,
    message: String,
}

impl BootError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

impl From<String> for BootError {
    fn from(message: String) -> Self {
        Self::new("internal", message)
    }
}

impl From<&str> for BootError {
    fn from(message: &str) -> Self {
        Self::new("internal", message)
    }
}

/// A URL with the credential taken off, for anything a person or a log will see.
///
/// ⚠ **These errors go two places, and the second is the one that made this urgent.**
/// `report` writes the message into `#velm-status` — visible in the corner of the page — and
/// then sends it to `/velm-report`, which `velmd` prints to its own stdout. So a stale
/// bookmark to a renamed board, or one dropped packet during boot, put the passphrase on the
/// screen *and* in the operator's terminal. `boards.js` states the posture this violated:
/// the passphrase must be "never in a URL, never in history and never in an access log", with
/// the board link as the one accepted exception. An error string re-sent to a log route is
/// not that exception.
///
/// Truncated rather than removed, because *which* address failed is the whole diagnostic.
fn without_token(url: &str) -> &str {
    url.split_once("?token=").map_or(url, |(head, _)| head)
}

/// Entry point. Called by the page once the canvas exists.
///
/// `board_url` names a source of Loro snapshot bytes — `velmd`'s
/// `/api/v1/boards/{id}/snapshot`, or a static `board.bin` during development —
/// and a picture's URL is `blob_base` + its BLAKE3 hash + `blob_suffix`. All three are
/// given by the page rather than built here, so the same wasm serves a `velmd` origin and a
/// directory of static files with no build flag telling the two apart. The suffix exists
/// because a token rides in the query string, which has to land after the hash.
///
/// Errors land in the console *and* in the DOM, because a wasm panic that only reaches the
/// console is invisible to anyone holding an iPad.
#[wasm_bindgen]
pub fn start(canvas_id: String, board_url: String, blob_base: String, blob_suffix: String) {
    console_error_panic_hook::set_once();
    let _ = console_log::init_with_level(log::Level::Info);
    REPORT_ORIGIN.with(|slot| *slot.borrow_mut() = origin_of(&board_url).unwrap_or_default());
    BOOT.with(|slot| *slot.borrow_mut() = BootState::Starting);
    wasm_bindgen_futures::spawn_local(async move {
        match boot(&canvas_id, &board_url, &blob_base, &blob_suffix).await {
            Ok(()) => BOOT.with(|slot| *slot.borrow_mut() = BootState::Ready),
            Err(error) => {
                log::error!("velm: {}", error.message);
                report(&error.message);
                BOOT.with(|slot| {
                    *slot.borrow_mut() =
                        BootState::Failed { code: error.code, message: error.message };
                });
            }
        }
    });
}

/// `scheme://host[:port]` of an absolute http(s) URL, or `None` for a relative one.
///
/// In a host application the board comes from `http://127.0.0.1:<port>/api/v1/...` while the
/// page itself is on the host's origin, and a report sent to the page's own `/velm-report`
/// would land in the host's asset handler and vanish. The API's origin is the server that logs.
fn origin_of(url: &str) -> Option<String> {
    let rest = url.strip_prefix("http://").or_else(|| url.strip_prefix("https://"))?;
    let scheme_len = url.len() - rest.len();
    let host_len = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    if host_len == 0 {
        return None;
    }
    Some(url[..scheme_len + host_len].to_owned())
}

fn report(message: &str) {
    if let Some(document) = web_sys::window().and_then(|w| w.document())
        && let Some(slot) = document.get_element_by_id("velm-status")
    {
        slot.set_text_content(Some(message));
    }
    // Also send it back to whatever served the page.
    //
    // A headless browser will not reliably hand back the DOM at the moment an async GPU
    // handshake finishes, so reading the verdict out of the page is a race. A request is
    // not: it either arrives in the server's log or it does not. This is the same reason
    // `--demo` fixtures print a verdict line rather than leaving the answer on screen.
    if let Some(window) = web_sys::window() {
        let origin = REPORT_ORIGIN.with(|slot| slot.borrow().clone());
        let url = format!("{origin}/velm-report?{}", js_sys::encode_uri_component(message));
        let _ = window.fetch_with_str(&url);
    }
}

// ---------------------------------------------------------------------------------------
// The host application: theme, accent, readiness and visibility
//
// Open Bot Code shows this page in an iframe and tells it, by `postMessage`, which theme it is
// in (`web/embed.js`, `docs/embed/protocol.md`). These are the exports that message lands on.
// None of them needs the viewer: the theme lives in `theme_mode`'s cells and every frame reads
// it, so a switch is drawn on the next frame with nothing to borrow and nothing to reload.
// ---------------------------------------------------------------------------------------

/// Draw the canvas in `"light"` or `"dark"`. `false` for any other word, which changes nothing.
///
/// Safe before boot: the first frame is then drawn in the right theme, which is what keeps a
/// dark host from flashing a light board while the GPU handshake runs.
#[wasm_bindgen]
pub fn set_theme(name: &str) -> bool {
    let Some(mode) = theme_mode::Mode::parse(name) else {
        log::warn!("velm: `{name}` is not a theme; it is light or dark");
        return false;
    };
    theme_mode::set_mode(mode);
    true
}

/// The theme the canvas is drawn in: `"light"` or `"dark"`.
#[wasm_bindgen]
pub fn current_theme() -> String {
    theme_mode::mode().name().to_owned()
}

/// The selection colour, as `#rrggbb` — the host's accent, so the ring on the board matches the
/// chrome around it. An empty string goes back to the palette's own. `false` for a string that
/// is not a hex colour, which changes nothing.
#[wasm_bindgen]
pub fn set_accent(hex: &str) -> bool {
    if hex.trim().is_empty() {
        theme_mode::set_accent(None);
        return true;
    }
    match theme_mode::parse_hex(hex) {
        Some(colour) => {
            theme_mode::set_accent(Some(colour.with_alpha(1.0)));
            true
        }
        None => false,
    }
}

/// `"<theme> canvas #rrggbb accent #rrggbb"`, for a fixture to read. The canvas is the colour
/// the last frame was actually cleared to — not the one the palette names — because the board's
/// own background can override it, and that override is the thing worth checking.
#[wasm_bindgen]
pub fn theme_report() -> String {
    format!(
        "{} canvas {} accent {}",
        theme_mode::mode().name(),
        theme_mode::to_hex(theme_mode::canvas()),
        theme_mode::to_hex(theme_mode::theme().accent)
    )
}

/// How boot is going, as JSON: `{"state":"starting"|"ready"|"failed","code":…,"message":…}`.
///
/// ⚠ **The answer to "did it work", where `camera_report` only answers "is it there yet".** A
/// failed boot leaves `camera_report` at `"none"` for ever, and a page that waited on that could
/// only time out — and then had nothing to say about *why*. `code` is one of protocol.md's.
#[wasm_bindgen]
pub fn boot_status() -> String {
    BOOT.with(|slot| match &*slot.borrow() {
        BootState::Starting => r#"{"state":"starting"}"#.to_owned(),
        BootState::Ready => r#"{"state":"ready"}"#.to_owned(),
        BootState::Failed { code, message } => serde_json::json!({
            "state": "failed",
            "code": code,
            "message": message,
        })
        .to_string(),
    })
}

/// Stop drawing (`true`) or start again (`false`) — a board tab that is not in front.
///
/// Sync and push keep running on their own timers; only the frame loop stands still, so a
/// hidden board costs no GPU time and is current the moment it is shown. Un-pausing re-arms the
/// loop once: [`LOOPING`] stops a second loop from starting beside a live one.
#[wasm_bindgen]
pub fn set_paused(paused: bool) {
    PAUSED.with(|cell| cell.set(paused));
    // Hidden: the GPU memory goes back after a grace. Shown: a rested board is drawn at once,
    // which brings it back (`rest`).
    rest::follow();
    if !paused
        && !LOOPING.with(std::cell::Cell::get)
        && VIEWER.with(|slot| slot.borrow().is_some())
    {
        schedule_frame();
    }
}

/// Zoom about the middle of the canvas — the bar's `+`/`−` buttons and the `+`/`-` keys.
///
/// The anchor is the viewport's centre rather than a pointer, because a button press has no
/// pointer worth aiming at: the same split `PasteAim` draws natively between `⌘V` and an
/// import. `Camera::viewport` is already in physical pixels — trap 4 — so unlike `input.rs`
/// there is no device ratio to apply here; that module converts because a DOM event hands it
/// CSS pixels and this one has no event.
///
/// A no-op, never a throw, when there is no board yet or a frame holds the viewer: the page
/// disables its own controls until `camera_report` first answers, and a panic here would be
/// an unhandled rejection inside a DOM listener rather than a message anybody sees.
#[wasm_bindgen]
pub fn zoom_by(factor: f64) {
    VIEWER.with(|slot| {
        if let Some(viewer) = slot.borrow().as_ref()
            && let Ok(mut viewer) = viewer.try_borrow_mut()
        {
            let size = viewer.camera.viewport();
            let middle = vellum_scene::ScreenPoint::new(size.width / 2.0, size.height / 2.0);
            viewer.camera.zoom_by(factor, middle);
        }
    });
}

/// Fit the whole board on screen — the bar's middle button and the `0` key.
///
/// Literally the two lines `boot` runs, so "fit" means exactly the view the board opened at
/// rather than something close to it. A board with no content bounds is left where it is.
#[wasm_bindgen]
pub fn fit_board() {
    VIEWER.with(|slot| {
        if let Some(viewer) = slot.borrow().as_ref()
            && let Ok(mut viewer) = viewer.try_borrow_mut()
            && let Some(bounds) = viewer.projection.content_bounds()
        {
            fit_view(&mut viewer.camera, bounds);
        }
    });
}

// ---------------------------------------------------------------------------------------
// Editing: what the page can ask the board to do
//
// ⚠ **Undo, redo, delete and select-all are NOT here — they are `crate::edit`'s own
// `velm_*` exports.** They live beside the state they change, and they already push through
// `announce` after the mutation and the reprojection. A second copy here looked tidier and
// would have called `note_edit` twice per edit.
// ---------------------------------------------------------------------------------------
//
// ⚠ **Every one of these is the last hop of a feature, and a hop with no caller is this
// repository's signature defect** — found nine times by its own count, and twice more today.
// They are grouped here so the list can be read against `web/tools.js` and `web/inspect.js`
// in one sitting: an export nothing calls, and a `mod.<name>` the JS calls that is not here,
// are the two shapes to look for.
//
// ⚠ **Every one takes the viewer through `try_borrow_mut` and answers rather than panicking.**
// These are called from DOM listeners, and `panic = "abort"` on wasm means a panic inside one
// is not an error anybody sees — it is the tab dying, with the board still on screen.
//
// ⚠ **Every one that changes the document ends with `after_edit`.** That is what reprojects,
// re-syncs the selection against the new projection, and pushes to the server. Forgetting it
// leaves the board drawn stale, hit-tested stale, and — worst — changed only in this tab.

/// Reproject, re-sync the selection, and send. The one place an edit is finished.
///
/// ⚠ **`push.tick` is called here, on the same frame, rather than left to the 250ms timer.**
/// That is the difference between "every edit pushes immediately" being a property of the
/// design and being a property of the *build*: a tab closed in the window between an edit and
/// the next tick would lose it, and this is the safety argument the whole editable client
/// rests on.
fn after_edit(viewer: &mut Viewer) {
    viewer.edit.sync(&viewer.projection);
    if let Some(push) = viewer.push.as_mut() {
        push.note_edit();
        push.tick(&viewer.board);
    }
}

/// Run something against the viewer, or answer the fallback if a frame holds it.
fn with_viewer<T>(fallback: T, f: impl FnOnce(&mut Viewer) -> T) -> T {
    VIEWER.with(|slot| {
        let Some(held) = slot.borrow().clone() else { return fallback };
        let Ok(mut viewer) = held.try_borrow_mut() else { return fallback };
        f(&mut viewer)
    })
}

/// Whether this board can be edited: `"yes"`, `"no"`, or `"wait"`.
///
/// ⚠ **Three answers, not two, and the two-answer version cost an afternoon.** It returned a
/// `bool` and took the viewer through `try_borrow_mut` — so *"a frame is mid-flight"* and
/// *"this board has no server"* were the same value, `false`. The frame loop holds that borrow
/// for most of every 16ms, so the page asking once got a coin flip, and a board that was
/// perfectly editable silently drew no toolbar at all. Measured through a probe: the palette
/// was laid out correctly at `12,61 100x397` and had simply never been mounted.
///
/// That is the **fourth** time today an export's "not ready" and its "no" have been one value
/// — `sync_status` answering `"off"` before boot, `camera_report` answering `"none"`, and this
/// twice. The shape is always the same and so is the fix: say which.
///
/// A **shared** borrow, too. `try_borrow_mut` fails while any borrow is out; this only needs
/// to read one `Option`, so it fails only during the frame itself.
#[wasm_bindgen]
pub fn can_edit() -> String {
    // ⚠ **Read from a flag, not from the viewer, and that is the third version of this.**
    //
    // It answered a `bool` through `try_borrow_mut`, so "a frame is mid-flight" and "no
    // server" were both `false`. Then it answered three strings through `try_borrow` — and
    // measured, it still said `"wait"` on **all 100 polls over two seconds**, because the
    // frame loop holds the inner borrow for the whole of every frame and a `setTimeout`
    // reliably lands inside one.
    //
    // The fix is not a better borrow, it is noticing that this is **not a question about the
    // viewer's current state**. Whether a board has a server behind it is settled at boot and
    // never changes, so it belongs in a flag that `boot` writes once — and then the answer
    // cannot be a coin flip, cannot be timing-dependent, and needs no borrow at all.
    //
    // `"wait"` survives for the window before `boot` finishes, which is real.
    EDITABLE.with(|flag| match flag.get() {
        Some(true) => "yes".to_owned(),
        Some(false) => "no".to_owned(),
        None => "wait".to_owned(),
    })
}

/// What is selected, as JSON, for the toolbar and the properties panel.
///
/// One derivation for both, so the bar and the panel cannot come to disagree about whether a
/// selection has a fill — which is the failure `context_bar`'s "derive from what it *has*"
/// rule exists to prevent, arriving by a second route.
#[wasm_bindgen]
pub fn selection_summary() -> String {
    with_viewer("{}".to_owned(), |viewer| {
        let selection = viewer.edit.selection().to_vec();
        let summary = style::summarise(&viewer.board, &viewer.projection, &selection);
        serde_json::to_string(&summary).unwrap_or_else(|_| "{}".to_owned())
    })
}

/// The words of what is selected, for the system clipboard's `text/plain` when the page copies
/// or cuts (`web/pictures.js`): each selected item's own text, in selection order, a blank line
/// between items. A shape, a picture or a stroke adds nothing; nothing with words answers `""`.
///
/// Read **before** a cut, which takes the items away.
#[wasm_bindgen]
pub fn velm_selection_text() -> String {
    with_viewer(String::new(), |viewer| {
        let mut words: Vec<String> = Vec::new();
        for id in viewer.edit.selection() {
            let Some(projected) = viewer.projection.get(*id) else { continue };
            let Some(text) = projected.item.kind.text() else { continue };
            let plain = text.to_plain();
            let plain = plain.trim();
            if !plain.is_empty() {
                words.push(plain.to_owned());
            }
        }
        words.join("\n\n")
    })
}

/// Apply one style change to the selection. The JSON is a `style::StyleEdit`.
///
/// Answers a sentence when the document cannot honour the change, and an empty string when it
/// could — because a control that silently does nothing is worse than one that says why. Font
/// *weight* is the live example: `Style` has no weight field.
#[wasm_bindgen]
pub fn style_selection(edit: String) -> String {
    with_viewer("the board is not ready".to_owned(), |viewer| {
        let Ok(parsed) = serde_json::from_str::<style::StyleEdit>(&edit) else {
            return format!("that is not a style change: {edit}");
        };
        // A command: a caret mid-word or an eraser sweep holding the board's one undo group is
        // settled first, as the desktop settles before every `Editor::edit` (VWEB, 17:50) —
        // otherwise the words typed after this change land outside any group.
        caret::settle(viewer);
        tools::settle_sweep(viewer);
        let selection = viewer.edit.selection().to_vec();
        let Viewer { board, projection, .. } = &mut *viewer;
        match style::apply_style(board, projection, &selection, parsed) {
            Ok(0) => String::new(),
            Ok(_) => {
                after_edit(viewer);
                String::new()
            }
            Err(why) => why,
        }
    })
}

/// Move, resize, rotate or reorder the selection. The JSON is a `style::Transform`.
#[wasm_bindgen]
pub fn transform_selection(change: String) -> String {
    with_viewer("the board is not ready".to_owned(), |viewer| {
        let Ok(parsed) = serde_json::from_str::<style::Transform>(&change) else {
            return format!("that is not a transform: {change}");
        };
        // Settled first, as `style_selection`.
        caret::settle(viewer);
        tools::settle_sweep(viewer);
        let selection = viewer.edit.selection().to_vec();
        let Viewer { board, projection, .. } = &mut *viewer;
        match style::apply_transform(board, projection, &selection, parsed) {
            Ok(0) => String::new(),
            Ok(_) => {
                after_edit(viewer);
                String::new()
            }
            Err(why) => why,
        }
    })
}

/// Search the board.
///
/// Answers `{"matches": [...], "indexed": n, "partial": bool}`.
///
/// ⚠ **`partial` is not decoration.** A board past `MAX_INDEXED_ITEMS` is searched only in
/// part, and a caller that does not say so is showing incomplete results as though they were
/// complete — which is the failure the cap exists to make *visible* rather than to hide. It
/// was reachable only through an accessor nothing called, which is the same thing as not
/// existing.
#[wasm_bindgen]
pub fn find(query: String) -> String {
    const EMPTY: &str = r#"{"matches":[],"indexed":0,"partial":false}"#;
    with_viewer(EMPTY.to_owned(), |viewer| {
        let Viewer { finder, projection, .. } = &mut *viewer;
        let matches = finder.search(projection, &query);
        let answer = serde_json::json!({
            "matches": matches,
            "indexed": finder.indexed(),
            "partial": finder.truncated(),
        });
        serde_json::to_string(&answer).unwrap_or_else(|_| EMPTY.to_owned())
    })
}

/// Put a search result on screen.
///
/// ⚠ `FIT_MARGIN` is a **fraction of the rectangle**, not a margin in pixels — passing pixels
/// here drives the fit below `MIN_ZOOM` and clamps, which opened every board at exactly 1.0%
/// once already.
#[wasm_bindgen]
pub fn focus_match(item: f64) -> bool {
    with_viewer(false, |viewer| {
        if !item.is_finite() || item < 0.0 {
            return false;
        }
        let Some(rect) = find::focus(&viewer.projection, item as u64) else { return false };
        fit_view(&mut viewer.camera, rect);
        // Backed off, so focusing one sticky does not fill the window with it. The cap is a
        // zoom a person would name — 150% as the readout shows it — so it is converted to the
        // camera's device pixels rather than compared with them directly.
        let size = viewer.camera.viewport();
        let middle = vellum_scene::ScreenPoint::new(size.width / 2.0, size.height / 2.0);
        let cap = view::device_zoom(find::FOCUS_MAX_ZOOM, device_ratio());
        let zoom = viewer.camera.zoom().min(cap);
        viewer.camera.set_zoom_about(zoom, middle);
        true
    })
}

/// The camera, as a string, for a fixture to read.
///
/// The one hop a test outside the wasm module cannot otherwise see. `input.rs` is driven by
/// DOM events, so the only honest way to check a gesture is to dispatch real events at the
/// real listeners and then ask what the camera did — which needs a reader, and this is it.
/// Trap 9's lesson in a second place: a fixture that calls the handler directly starts
/// downstream of everything that can go wrong between the browser and the handler.
///
/// `"<zoom> <centre x> <centre y> <css zoom>"`: the camera's zoom in **device** pixels per
/// world unit (what `world_to_screen` uses, so a page converting world units to its own CSS
/// pixels divides by `devicePixelRatio`, as `tools.js` does), the centre in world units, and
/// the zoom as a person reads it — world units per **CSS** pixel, `view::css_zoom` — which is
/// the number a zoom readout shows and the one "100%" sets. The fourth field was added after
/// the first three, so a reader that splits and takes three is unaffected. `"none"` before
/// boot, `"busy"` while a frame holds the viewer.
#[wasm_bindgen]
pub fn camera_report() -> String {
    VIEWER.with(|slot| match slot.borrow().as_ref() {
        Some(viewer) => match viewer.try_borrow() {
            Ok(viewer) => {
                let centre = viewer.camera.center();
                let zoom = viewer.camera.zoom();
                let css = view::css_zoom(zoom, device_ratio());
                format!("{zoom:.6} {:.3} {:.3} {css:.6}", centre.x, centre.y)
            }
            Err(_) => "busy".to_owned(),
        },
        None => "none".to_owned(),
    })
}

/// The view as JSON, for a fixture checking where a fit put the board: `{zoom, cssZoom,
/// ratio, centre: [x, y], viewport: [w, h], content: [x, y, w, h] | null, inset}` — the
/// camera's device-pixel zoom, the zoom a person reads, the device-pixel ratio, the centre in
/// world units, the canvas in device pixels, the board's content bounds in world units, and
/// the islands' reach a fit keeps clear of, in CSS pixels. `"none"` before boot, `"busy"`
/// while a frame holds the viewer. Reads only.
#[wasm_bindgen]
pub fn view_report() -> String {
    VIEWER.with(|slot| match slot.borrow().as_ref() {
        Some(viewer) => match viewer.try_borrow() {
            Ok(viewer) => {
                let ratio = device_ratio();
                let zoom = viewer.camera.zoom();
                let centre = viewer.camera.center();
                let size = viewer.camera.viewport();
                let content = viewer.projection.content_bounds().map(|rect| {
                    [rect.min.x, rect.min.y, rect.width(), rect.height()]
                });
                serde_json::json!({
                    "zoom": zoom,
                    "cssZoom": view::css_zoom(zoom, ratio),
                    "ratio": ratio,
                    "centre": [centre.x, centre.y],
                    "viewport": [size.width, size.height],
                    "content": content,
                    "inset": FIT_INSET.with(std::cell::Cell::get),
                })
                .to_string()
            }
            Err(_) => "busy".to_owned(),
        },
        None => "none".to_owned(),
    })
}

/// What this tab's words need and no face in it maps (QA-4), as JSON for `web/fonts.js`:
/// `[{"chars":"…","bold":false}]`. Each character is asked for once per weight for the life
/// of the tab, at most 256 to a request (`vellum_text::FallbackRequests`). A Latin board's
/// answer is always `[]`. Also `[]` before boot and while a frame holds the viewer; what is
/// queued then is still queued at the next call.
#[wasm_bindgen]
pub fn velm_font_wants() -> String {
    with_viewer(String::from("[]"), |viewer| {
        let wants: Vec<serde_json::Value> = viewer
            .text
            .font_wants()
            .into_iter()
            .map(|want| serde_json::json!({ "chars": want.chars, "bold": want.bold }))
            .collect();
        serde_json::Value::Array(wants).to_string()
    })
}

/// Whether to fetch the face velmd listed as `id`: `true` the first time it is named, `false`
/// once it is loaded or on its way.
#[wasm_bindgen]
pub fn velm_font_claim(id: &str) -> bool {
    with_viewer(false, |viewer| viewer.text.claim_face(id))
}

/// Loads a face's file from `GET /api/v1/fonts/{id}`. `drawn` is the list's flag for it: a
/// colour face sent as metrics, whose glyphs the page's canvas draws. On success every shaped
/// block, fitted size and widget is dropped, because they were shaped without the face, and
/// the next frame lays them out again. Answers whether the face loaded; the reason for a
/// `false` is in the log.
#[wasm_bindgen]
pub fn velm_font_add(bytes: Vec<u8>, drawn: bool) -> bool {
    with_viewer(false, |viewer| match viewer.text.add_face(bytes, drawn) {
        Ok(_) => {
            // Tables, mind maps and kanban keep their own shaped words.
            viewer.widgets.retain_visible(&[]);
            true
        }
        Err(why) => {
            log::warn!("velm fonts: a face from velmd would not load: {why}");
            false
        }
    })
}

/// A list request that failed (velmd restarting, a network error): its characters may be
/// noted, and asked for, again.
#[wasm_bindgen]
pub fn velm_font_failed(chars: &str, bold: bool) {
    with_viewer((), |viewer| {
        viewer.text.retry_fonts(&vellum_text::FontWant { chars: chars.to_owned(), bold });
    });
}

/// A face whose download failed: it may be claimed again.
#[wasm_bindgen]
pub fn velm_font_release(id: &str) {
    with_viewer((), |viewer| viewer.text.release_face(id));
}

/// The language Han characters with no kana or Hangul beside them are drawn in, from a
/// locale tag (`ja-JP`, `ko`, `zh-Hant-TW`; `ja_JP.UTF-8` is read too): Japanese for `ja…`,
/// Korean for `ko…`, Chinese otherwise — the desktop's rule, which takes the machine's locale.
/// `web/viewer.js` passes the host's locale when `velm:init` named one, else
/// `navigator.language`, and again whenever either changes. An empty tag goes back to the
/// browser's language.
///
/// Safe before [`start`]: the text layer is built with it, so the first frame is drawn in it.
/// Later, the next frame applies it, and a change of language lays every block out again (see
/// `TextLayer::follow_locale`). `false` for a tag longer than 64 characters or with a
/// character no locale tag has, which changes nothing.
#[wasm_bindgen]
pub fn velm_set_locale(locale: &str) -> bool {
    let locale = locale.trim();
    if locale.len() > 64
        || !locale.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '@'))
    {
        log::warn!("velm text: `{locale}` is not a locale tag; the language stays as it was");
        return false;
    }
    LOCALE.with(|cell| {
        let mut held = cell.borrow_mut();
        if held.1 != locale {
            held.0 = held.0.wrapping_add(1);
            locale.clone_into(&mut held.1);
        }
    });
    true
}

/// For a test harness: `{"blocks": n, "missing": m, "lang": "chinese" | "japanese" |
/// "korean"}`, the blocks shaped now, how many of them still hold a NO GLYPH (a character no
/// face here maps), and the language Han with no cue is drawn in. `"none"` before boot,
/// `"busy"` while a frame holds the viewer. Reads only.
#[wasm_bindgen]
pub fn velm_font_report() -> String {
    VIEWER.with(|slot| match slot.borrow().as_ref() {
        Some(viewer) => match viewer.try_borrow() {
            Ok(viewer) => {
                let (blocks, missing) = viewer.text.glyph_report();
                let lang = viewer.text.cjk_lang_name();
                serde_json::json!({ "blocks": blocks, "missing": missing, "lang": lang })
                    .to_string()
            }
            Err(_) => "busy".to_owned(),
        },
        None => "none".to_owned(),
    })
}

/// Post a fixture's verdict back to whatever served the page.
///
/// Same channel as [`report`], and for the same reason: reading a verdict out of the DOM of
/// a headless browser is a race, and a request either arrives in the server's log or it does
/// not. A fixture running on the user's own iPad reports through this too.
#[wasm_bindgen]
pub fn verdict(line: &str) {
    log::info!("velm fixture: {line}");
    report(line);
}

async fn boot(
    canvas_id: &str,
    board_url: &str,
    blob_base: &str,
    blob_suffix: &str,
) -> Result<(), BootError> {
    // Reported in the status line beside the item count. Cold start is the headline metric
    // this port is worst at — `docs/01` budgets 300ms for the desktop app and a tab will not
    // meet it — so it is measured on the device rather than estimated on this one.
    let began = web_time::Instant::now();
    let window = web_sys::window().ok_or("no window")?;
    let document = window.document().ok_or("no document")?;
    let canvas: web_sys::HtmlCanvasElement = document
        .get_element_by_id(canvas_id)
        .ok_or_else(|| format!("no element with id {canvas_id:?}"))?
        .dyn_into()
        .map_err(|_| "that element is not a <canvas>".to_owned())?;
    CANVAS.with(|slot| *slot.borrow_mut() = Some(canvas.clone()));

    report("Asking for a GPU…");

    // `Backends::all()` includes BROWSER_WEBGPU on wasm. No WebGL fallback is requested and
    // none would work: `vellum-render` binds a storage buffer to the vertex stage, which
    // WebGL2 does not allow at all. The probe page measures that limit before any of this.
    let instance = wgpu::Instance::default();
    let surface = instance
        .create_surface(wgpu::SurfaceTarget::Canvas(canvas.clone()))
        .map_err(|e| {
            BootError::new("gpu-unavailable", format!("cannot draw on that canvas: {e}"))
        })?;

    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: Some(&surface),
            ..Default::default()
        })
        .await
        .map_err(|_| {
            BootError::new(
                "gpu-unavailable",
                "This browser has WebGPU but would not give the page a GPU. On an iPad that \
                 usually means iPadOS 25 or older — Safari only gained WebGPU in 26.",
            )
        })?;

    // Exactly what `vellum-app/src/surface.rs` asks for: the WebGPU baseline, and no
    // features at all. Staying here is the whole reason the renderer needed no changes.
    let (device, queue) = adapter
        .request_device(&wgpu::DeviceDescriptor {
            label: Some("velm"),
            required_features: wgpu::Features::empty(),
            required_limits: wgpu::Limits::default(),
            ..Default::default()
        })
        .await
        .map_err(|e| {
            BootError::new(
                "gpu-unavailable",
                format!("this GPU cannot meet the WebGPU baseline: {e}"),
            )
        })?;

    report("Fetching the board…");
    let bytes = fetch_board(board_url).await?;
    let board = Board::from_bytes(&bytes)
        .map_err(|e| BootError::new("bad-board", format!("that is not a Velm board: {e}")))?;

    let mut projection = Projection::new();
    projection
        .rebuild(&board)
        .map_err(|e| BootError::new("bad-board", format!("cannot lay the board out: {e}")))?;

    let (width, height) = size_of(&canvas, &window);
    let mut camera = Camera::new(ScreenSize::new(width as f64, height as f64));
    // An empty board opens at 100% as a person reads it — one world unit per CSS pixel — and
    // the camera's zoom is expressed for the ratio the canvas was just sized at.
    camera.set_zoom_about(
        view::device_zoom(1.0, device_ratio()),
        vellum_scene::ScreenPoint::new(width as f64 / 2.0, height as f64 / 2.0),
    );
    CAMERA_RATIO.with(|cell| cell.set(device_ratio()));
    // A camera from the URL, for comparing this against the desktop app at a matched view.
    // `?zoom=1&cx=…&cy=…` is the browser's `--zoom` and it exists for the same reason: two
    // screenshots of the same board at different cameras cannot be compared, and eyeballing
    // "about the same place" is how an hour goes into a difference that was never there.
    let override_camera = camera_from_url(&window);
    if let Some(bounds) = projection.content_bounds() {
        // ⚠ **A fraction of the rect, not a margin in pixels.** This shipped as `40.0`,
        // meaning eighty-one times the board's own size, which drove the fit below
        // `MIN_ZOOM` and clamped — so every board opened at exactly 1.0% with its content
        // in a small clump in the middle, and the round number is the tell. Native's
        // `FIT_MARGIN` is 0.02 and this matches it, so a board opens the same way in both —
        // inside the canvas less the islands' reach, as the desktop fits inside its panels.
        fit_view(&mut camera, bounds);
    }
    if let Some((zoom, centre)) = override_camera {
        let middle = vellum_scene::ScreenPoint::new(width as f64 / 2.0, height as f64 / 2.0);
        camera.set_zoom_about(zoom, middle);
        if let Some((x, y)) = centre {
            camera.set_center(vellum_scene::WorldPoint::new(x, y));
        }
    }

    let format = surface
        .get_capabilities(&adapter)
        .formats
        .first()
        .copied()
        .unwrap_or(wgpu::TextureFormat::Bgra8Unorm);
    let mut config = surface
        .get_default_config(&adapter, width, height)
        .ok_or_else(|| {
            BootError::new("gpu-unavailable", "this GPU cannot present to that canvas")
        })?;
    config.format = format;
    config.present_mode = wgpu::PresentMode::AutoVsync;
    surface.configure(&device, &config);

    let renderer = Renderer::new(&device, format);
    let msaa = Msaa::new(&device, format, width, height);
    let background = board.background();
    // The theme the page asked for before boot — `set_theme` is safe to call first, and the
    // host does — so the very first frame is already the right colour.
    let clear = clear_for(&background);
    theme_mode::note_canvas(clear);

    let items = projection.len();
    // Derived from the URL the snapshot came back through, rather than from a new parameter:
    // the page built that string with its own encoding and its own token, and it is known to
    // work because the board on screen arrived through it. `None` for `./board.bin`, which is
    // a static file with nothing to sync with — that falls out of the parse, not a flag.
    let live = live::from_snapshot_url(board_url, live::DEFAULT_PERIOD_MS);
    if live.is_none() {
        log::info!("velm sync: this board came from a static file, so there is nothing to poll");
    }
    // ⚠ Reused, never re-derived. The page built the snapshot URL with its own encoding and
    // its own token; `from_snapshot_url` has already turned it into a sync endpoint, and a
    // second derivation could disagree with the first on exactly the boards whose names are
    // not identifiers — which is most of this user's.
    let push = live.as_ref().map(|live| push::Pusher::new(live.endpoint().to_owned()));
    // Settled here, once, so `can_edit` never has to borrow the viewer to answer it.
    EDITABLE.with(|flag| flag.set(Some(push.is_some())));
    let viewer = Rc::new(RefCell::new(Viewer {
        device,
        queue,
        surface,
        config,
        renderer,
        msaa,
        rest: rest::Rest::Awake,
        canvas_hidden: false,
        board,
        projection,
        camera,
        clear,
        background,
        text: text::TextLayer::new()?,
        images: images::ImageLayer::new(blob_base, blob_suffix),
        shapes: shapes::ShapeLayer::new(),
        strokes: strokes::StrokeLayer::new(),
        widgets: widgets::WidgetLayer::new(),
        badges: badges::BadgeLayer::new(),
        live,
        push,
        edit: edit::EditState::new(),
        finder: find::Finder::new(),
        tools: tools::ToolState::new(),
        handles: handles::Handles::new(),
        caret: caret::CaretState::new(),
    }));

    // Prove the board actually drew, rather than trusting that it did.
    //
    // A screenshot cannot answer this: a GPU canvas captures black in a headless browser, and
    // a locked machine photographs its lock screen. So the client renders one frame into an
    // offscreen texture, reads the pixels back, and counts how many differ from the clear
    // colour. That is an assertion rather than a photograph, it runs on the device the user
    // is actually holding, and it is the same discipline `--demo` fixtures use natively:
    // report a measured number with a verdict, never an intention.
    let pending = viewer.borrow_mut().begin_self_check();
    let drawn = match pending {
        Some(readback) => readback.count().await,
        None => None,
    };

    input::attach(&canvas, Rc::clone(&viewer));
    VIEWER.with(|slot| *slot.borrow_mut() = Some(Rc::clone(&viewer)));

    // The status line names the camera as well as the count, and that is not decoration:
    // every screenshot taken of this page afterwards is self-describing. A board that draws
    // in one small clump is either a bad fit or a wide-but-empty extent, and those two look
    // identical in a photograph and are told apart by one number.
    let view = {
        let viewer = viewer.borrow();
        let bounds = viewer.projection.content_bounds();
        match bounds {
            Some(rect) => format!(
                " · {:.1}% · board {:.0}x{:.0} at ({:.0}, {:.0})",
                view::css_zoom(viewer.camera.zoom(), device_ratio()) * 100.0,
                rect.width(),
                rect.height(),
                viewer.camera.center().x,
                viewer.camera.center().y
            ),
            None => String::new(),
        }
    };
    let ms = began.elapsed().as_millis();
    report(&match drawn {
        Some(painted) if painted > 0 => {
            format!("{items} items · {painted} pixels painted{view} · {ms}ms")
        }
        // A new board: nothing to paint is the right answer, not a fault. Without this arm
        // every empty board — the first thing anyone opens — said it was "not drawing".
        Some(_) if items == 0 => format!("0 items · an empty board{view} · {ms}ms"),
        Some(_) => {
            format!("{items} items · NOTHING PAINTED — the board is not drawing{view} · {ms}ms")
        }
        None => format!("{items} items · could not read the frame back{view} · {ms}ms"),
    });
    schedule_frame();
    // ⚠ **After `VIEWER` is installed above** — `live::tick` reads it, and a timer armed
    // before it would spend its first ticks finding nothing. This one line is the entire
    // reachability of `crate::live`: without it the file compiles, its logic is right, and
    // no board ever asks the server anything. That is this repository's signature defect,
    // found nine times by its own count, so the call is commented rather than merely present.
    live::drive();
    // ⚠ **The entire reachability of `crate::push`.** Without this the file compiles, its
    // logic is right, and no edit ever leaves the tab. It also arms the `pagehide` flush,
    // which is the one thing standing between a closed tab and a lost edit.
    push::drive();
    // A hidden board gives its GPU memory back (`rest`): the page's own hiding is listened
    // for from here, and a board that booted hidden starts its timers now.
    rest::attach();
    Ok(())
}

/// The multisampled attachment the board pass draws into.
///
/// `RENDER_ATTACHMENT` only, and the pass stores `Discard`: on a tile-based GPU -- every
/// Apple one, which is what an iPad is -- the samples then never reach memory at all, so 4x
/// MSAA costs bandwidth it never spends. That reasoning is `vellum-render`'s, not new here.
///
/// ⚠ The texture is kept beside its view so it can be **destroyed** when it is replaced or done
/// with. On the web a dropped texture stays on the GPU until the page's garbage collector
/// reaches its handle — four samples a pixel of the whole canvas, 52 MB at 2x on an 1100×740
/// one (REV-VOBC 23:10).
pub(crate) struct Msaa {
    texture: wgpu::Texture,
    pub(crate) view: wgpu::TextureView,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

impl Msaa {
    pub(crate) fn new(device: &wgpu::Device, format: wgpu::TextureFormat, width: u32, height: u32) -> Self {
        let (width, height) = (width.max(1), height.max(1));
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("velm-msaa"),
            size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: vellum_render::BOARD_SAMPLES,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        Self { texture, view, width, height }
    }

    /// Gives the samples back to the GPU, once the work already submitted with them is done.
    /// Not to be drawn into after this.
    pub(crate) fn destroy(&self) {
        self.texture.destroy();
    }
}

/// `?zoom=`, `?cx=`, `?cy=` — a camera, for comparing against the desktop app.
fn camera_from_url(window: &web_sys::Window) -> Option<(f64, Option<(f64, f64)>)> {
    let search = window.location().search().ok()?;
    let get = |name: &str| -> Option<f64> {
        search
            .trim_start_matches('?')
            .split('&')
            .find_map(|pair| pair.strip_prefix(name)?.parse::<f64>().ok())
    };
    let zoom = get("zoom=")?;
    let centre = match (get("cx="), get("cy=")) {
        (Some(x), Some(y)) => Some((x, y)),
        _ => None,
    };
    Some((zoom, centre))
}

/// The canvas in physical pixels.
///
/// Screen coordinates are physical pixels everywhere in Velm — trap 4 in `CLAUDE.md` — and
/// mixing them with CSS pixels makes zoom-at-cursor drift by exactly the device ratio.
fn size_of(canvas: &web_sys::HtmlCanvasElement, window: &web_sys::Window) -> (u32, u32) {
    let ratio = view::device_ratio(window.device_pixel_ratio());
    CANVAS_RATIO.with(|cell| cell.set(ratio));
    let rect = canvas.get_bounding_client_rect();
    let width = ((rect.width() * ratio).round() as u32).max(1);
    let height = ((rect.height() * ratio).round() as u32).max(1);
    // A resting board keeps its canvas at 1×1 until it wakes (`rest`), which sizes it again.
    if !rest::resting() {
        canvas.set_width(width);
        canvas.set_height(height);
    }
    (width, height)
}

/// The colour the canvas clears to, for this board in the current theme.
///
/// ⚠ Light mode goes through `board::clear_colour` exactly as it always did, so a light board's
/// background is decided by the same line it was decided by before dark mode existed; only dark
/// mode takes `theme_mode`'s rule (a light background the board chose gives way to the dark
/// canvas — see `theme_mode::DARK_BOARD_MAX_LUMINANCE`). One function for `boot`, every frame,
/// and `live::merge`, so the three cannot come to disagree about a board's colour.
fn clear_for(background: &vellum_doc::Background) -> Rgba {
    match theme_mode::mode() {
        theme_mode::Mode::Light => {
            board::clear_colour(background, vellum_project::theme::Theme::LIGHT.canvas)
        }
        theme_mode::Mode::Dark => theme_mode::clear_colour(background),
    }
}

/// The board's snapshot, with a failure the host can act on.
///
/// A 401 or 403 is the token, a 404 is a board that is not there, and a request that never
/// answered is the server; `fetch` alone said all three as one sentence.
async fn fetch_board(url: &str) -> Result<Vec<u8>, BootError> {
    let window = web_sys::window().ok_or("no window")?;
    let response = wasm_bindgen_futures::JsFuture::from(window.fetch_with_str(url))
        .await
        .map_err(|_| {
            BootError::new("api-unreachable", format!("could not reach {}", without_token(url)))
        })?;
    let response: web_sys::Response = response.dyn_into().map_err(|_| "bad response")?;
    if !response.ok() {
        let status = response.status();
        let code = match status {
            401 | 403 => "unauthorized",
            404 => "board-missing",
            _ => "api-unreachable",
        };
        return Err(BootError::new(code, format!("{} answered {status}", without_token(url))));
    }
    let buffer = wasm_bindgen_futures::JsFuture::from(
        response.array_buffer().map_err(|_| "no body")?,
    )
    .await
    .map_err(|_| BootError::new("api-unreachable", "could not read the board"))?;
    Ok(js_sys::Uint8Array::new(&buffer).to_vec())
}

/// One frame, now: the density followed, then the board drawn. The frame loop's body, and what
/// draws a hidden board the moment it is shown again (`rest::follow`), which wakes it first.
fn draw_now(viewer: &RefCell<Viewer>) {
    follow_density(viewer);
    if let Ok(mut viewer) = viewer.try_borrow_mut() {
        viewer.frame();
    }
}

fn schedule_frame() {
    LOOPING.with(|cell| cell.set(true));
    let closure = Closure::<dyn FnMut()>::once(move || {
        // ⚠ **Paused stops the loop rather than skipping frames.** A board tab behind another
        // one would otherwise wake sixty times a second to do nothing; `set_paused(false)`
        // re-arms it, and `LOOPING` is what stops that from starting a second loop.
        if PAUSED.with(std::cell::Cell::get) {
            LOOPING.with(|cell| cell.set(false));
            return;
        }
        VIEWER.with(|slot| {
            if let Some(viewer) = slot.borrow().as_ref() {
                draw_now(viewer);
            }
        });
        schedule_frame();
    });
    if let Some(window) = web_sys::window()
        && window.request_animation_frame(closure.as_ref().unchecked_ref()).is_err()
    {
        LOOPING.with(|cell| cell.set(false));
    }
    // Handed to the browser, which calls it once and releases it. Dropping it here would
    // cancel the frame instead.
    closure.forget();
}

/// A frame the GPU has been asked to hand back, waiting to be counted.
struct Readback {
    buffer: wgpu::Buffer,
    done: futures_channel::oneshot::Receiver<Result<(), wgpu::BufferAsyncError>>,
    /// What the frame was drawn into, destroyed once it is read: on the web a dropped texture
    /// stays on the GPU until the garbage collector reaches it.
    target: wgpu::Texture,
    msaa: Msaa,
}

impl Readback {
    /// How many pixels are not the background.
    ///
    /// Returns `None` if the read-back could not complete, which is a different answer from
    /// zero and must not be reported as a failure: some browsers and power modes decline to
    /// map a buffer without a live frame loop, and calling that "the board is broken" would
    /// be the probe page's mistake repeated.
    async fn count(self) -> Option<u32> {
        // On the web the device is ticked by the browser, so there is nothing to poll; the
        // callback arrives when the queue drains.
        let mapped = matches!(self.done.await, Ok(Ok(())));
        self.target.destroy();
        self.msaa.destroy();
        let painted = if mapped {
            self.buffer.slice(..).get_mapped_range().ok().map(|data| {
                // Cleared to black, so anything not black is something the renderer drew.
                data.chunks_exact(4).filter(|p| p[0] > 4 || p[1] > 4 || p[2] > 4).count() as u32
            })
        } else {
            None
        };
        self.buffer.destroy();
        painted
    }
}

impl Viewer {
    /// Render one frame offscreen and ask the GPU to hand the pixels back.
    ///
    /// ⚠ **Split from the counting on purpose, and the seam is where the `await` is.** The
    /// caller holds the `Viewer` in a `RefCell`, and awaiting while that borrow is live is a
    /// panic waiting for a second borrower — today there is none, because this runs before
    /// the listeners are attached and before the frame loop starts, which is exactly the
    /// kind of "safe because of what happens to be true elsewhere" this file should not
    /// rely on. So the borrow ends when this returns, and [`Readback::count`] awaits with
    /// nothing borrowed at all.
    fn begin_self_check(&mut self) -> Option<Readback> {
        const SIDE: u32 = 256;
        // ⚠ The renderer's pipelines are built once, for the surface's format. A readback
        // target in any other format is rejected -- WebGPU matches the whole attachment
        // state, not just the sample count, and the board silently draws nothing. Found
        // exactly that way: the sample count was fixed first and the format failed next.
        let format = self.config.format;
        let target = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("velm-self-check"),
            size: wgpu::Extent3d { width: SIDE, height: SIDE, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let view = target.create_view(&wgpu::TextureViewDescriptor::default());
        let msaa = Msaa::new(&self.device, format, SIDE, SIDE);

        // The same camera the canvas uses, squared to the readback target so the fitted
        // board lands inside it.
        let mut camera = self.camera;
        camera.set_viewport(ScreenSize::new(SIDE as f64, SIDE as f64));
        if let Some(bounds) = self.projection.content_bounds() {
            // The same fraction the canvas fits with. It read `8.0` here, meaning seventeen
            // times the board — enough to drive the fit past `MIN_ZOOM` and clamp, so this
            // probe was answering about a view nobody would ever see.
            camera.fit_to_rect(bounds, FIT_MARGIN);
        }

        let mut list = DrawList::new();
        list.view(View::board(&camera));
        let mut visible: Vec<&SceneItem> = Vec::new();
        self.projection.scene().collect_visible(&camera, &mut visible);
        visible.sort_by_key(|item| item.z);
        for item in visible {
            list.push_scene_item(item, &camera);
        }

        self.renderer.begin_frame();
        self.renderer.prepare(&self.device, &self.queue, &list);

        let row = SIDE * 4;
        let readback = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("velm-self-check-readback"),
            size: (row * SIDE) as u64,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("velm-self-check"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &msaa.view,
                    resolve_target: Some(&view),
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Discard,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                ..Default::default()
            });
            self.renderer.draw(&mut pass);
        }
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &target,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &readback,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(row),
                    rows_per_image: Some(SIDE),
                },
            },
            wgpu::Extent3d { width: SIDE, height: SIDE, depth_or_array_layers: 1 },
        );
        self.queue.submit(Some(encoder.finish()));

        let (send, recv) = futures_channel::oneshot::channel();
        readback
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |result| {
                let _ = send.send(result);
            });
        Some(Readback { buffer: readback, done: recv, target, msaa })
    }

    fn resize(&mut self, width: u32, height: u32) {
        if width == 0 || height == 0 || (width == self.config.width && height == self.config.height)
        {
            return;
        }
        self.config.width = width;
        self.config.height = height;
        self.camera
            .set_viewport(ScreenSize::new(width as f64, height as f64));
        // A resting board keeps its 1×1 canvas and samples; waking configures both at this
        // size (`rest`).
        if self.rest != rest::Rest::Awake {
            return;
        }
        self.surface.configure(&self.device, &self.config);
        // Rebuilt with the surface. An MSAA attachment left at the old size makes every
        // frame after a resize a validation error, and the board silently stops drawing.
        self.msaa.destroy();
        self.msaa = Msaa::new(&self.device, self.config.format, width, height);
    }

    fn frame(&mut self) {
        // A board drawn while it rests has just been shown again: its canvas, samples and glyph
        // pages come back first (`rest`).
        self.wake();
        // A locale the page changed since the last frame (`velm_set_locale`). When it changes
        // the language Han is read in, the text layer dropped its blocks; tables, mind maps
        // and kanban keep their own shaped words, so theirs go too.
        if self.text.follow_locale() {
            self.widgets.retain_visible(&[]);
        }
        // ⚠ **The palette is read once per frame, from `theme_mode`, and never cached on the
        // viewer.** That is the whole of live theme switching: `set_theme` writes a cell, and
        // the next frame — this line — draws in it. The clear colour is re-derived for the same
        // reason; a board's own background is document state and is honoured by `clear_for`.
        let palette = theme_mode::theme();
        self.clear = clear_for(&self.background);
        theme_mode::note_canvas(self.clear);

        // The same arms `vellum-app/src/surface.rs` handles, and for the same reasons. The
        // one that matters most on the web is `Occluded`: a backgrounded tab is never
        // presented to, so a frame counter alone cannot tell a working composite from a
        // blank one.
        let frame = match self.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(texture) => texture,
            wgpu::CurrentSurfaceTexture::Suboptimal(texture) => {
                // Usable this frame; the swapchain no longer matches the canvas.
                self.surface.configure(&self.device, &self.config);
                texture
            }
            wgpu::CurrentSurfaceTexture::Outdated | wgpu::CurrentSurfaceTexture::Lost => {
                self.surface.configure(&self.device, &self.config);
                return;
            }
            _ => return,
        };
        let view = frame
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default());

        // Upload whatever finished decoding since the last frame, before the list is built,
        // so a picture that arrived is drawn this frame rather than the next one.
        self.images
            .drain(&self.device, &self.queue, self.renderer.textures_mut());
        // Every distinct zoom mints a whole new set of glyph bitmaps and the engine's cache
        // has no eviction of its own, so a pinch would otherwise leave one set per frame
        // resident for the life of the tab.
        self.text.note_scale(self.camera.zoom() as f32);

        let mut list = DrawList::new();
        // Both views are registered up front and flipped between, exactly as `draw.rs` does.
        // Quads live in camera-relative world pixels; **glyphs live in physical screen
        // pixels**, because they are rasterised at a physical size and positioning them in
        // world units would resample every one. CLAUDE.md names this flip as the reason text
        // ends the quad batch once per item.
        let board = list.view(View::board(&self.camera));
        let screen = list.view(View::screen(self.camera.viewport()));
        // The board's own surface, before anything on it. In the screen view, because a dot
        // sized in world units is a smear at a fitted 4% and a disc at 8x.
        list.use_view(screen);
        board::push_grid(&mut list, &self.camera, &self.background, palette.grid);
        list.use_view(board);

        // Only what the camera can see. This is the project's whole thesis -- frame cost
        // scales with what is on screen, not with what exists -- and it is the R-tree that
        // makes it true, on this target exactly as on the desktop.
        let mut visible: Vec<&SceneItem> = Vec::new();
        self.projection
            .scene()
            .collect_visible(&self.camera, &mut visible);
        // Painter's order. Frames take a negative z band so they draw behind everything,
        // which is decided once in `vellum_project::project` rather than here.
        visible.sort_by_key(|item| item.z);
        let zoom = self.camera.zoom() as f32;
        let theme = &palette;
        let stroke_colour = theme.stroke;
        let mut on_screen = Vec::with_capacity(visible.len());

        // **One loop, dispatching per kind.** The order these are pushed in *is* the paint
        // order, so a second pass over the same items draws above every quad regardless of
        // z — which is why the pictures and the strokes cannot be their own loops. `draw.rs`
        // is one loop for exactly this reason.
        for item in &visible {
            // ⚠ **After the push, never before.** `on_screen` is what the four caches are
            // pruned against, so guarding above it would drop a clipped item's shaped text
            // and tessellated ink — and re-derive both the moment a frame drag momentarily
            // separated from a child. `draw.rs` prunes on projection membership and never on
            // clipping, and this keeps that property identical on both front ends.
            on_screen.push(item.id);
            let Some(projected) = self.projection.get(item.id) else {
                list.push_scene_item(item, &self.camera);
                continue;
            };
            // An item whose frame no longer contains it is not drawn. Miro's rule, and the
            // desktop app's since feedback 39 — without it the two applications draw
            // different boards, which is worse than either drawing less.
            if vellum_project::frame::clipped_by_frame(projected, &self.projection) {
                continue;
            }
            match &projected.item.kind {
                // ⚠ **Triangles, and deliberately no quad behind them.**
                // `push_scene_item` draws one solid box per item in the item's dominant
                // colour — the scene layer's honest fallback for a kind the caller has not
                // taught the renderer about. For a sticky that is nearly the drawing; for a
                // pen stroke it is a filled rectangle the size of the stroke's bounding box,
                // which is what the browser was painting where the desktop paints a line.
                vellum_doc::ItemKind::Ink { .. } => {
                    self.strokes.push_ink(
                        &mut list,
                        &self.camera,
                        item.id,
                        &self.projection,
                        stroke_colour,
                    );
                }
                // ⚠ **And no quad behind it**, for the reason the ink arm above records: a
                // shape's `push_scene_item` payload is a solid box over its whole bounding
                // rectangle, and the silhouette lands in a later batch — so an ellipse, a
                // diamond or a star would show a filled rectangle through every corner it
                // does not fill. For a shape the box is the negation of the drawing.
                vellum_doc::ItemKind::Shape { .. } => {
                    self.shapes.push(&mut list, &self.camera, item.id, &self.projection, theme);
                }
                vellum_doc::ItemKind::Connector { .. } => {
                    self.strokes.push_connector(
                        &mut list,
                        &self.camera,
                        item.id,
                        &self.projection,
                        stroke_colour,
                    );
                }
                // ⚠ **And no quad behind these either.** The four structured widgets are the
                // last kinds that were falling through to `push_scene_item`, which drew each
                // of them as one flat coloured rectangle — a table with no grid, a chart with
                // no bars, a kanban with no columns. Their own geometry replaces the box
                // rather than sitting on it, for the ink arm's reason: the box is drawn in a
                // batch that lands underneath, so it would show through every gap the drawing
                // deliberately leaves.
                vellum_doc::ItemKind::Table { .. }
                | vellum_doc::ItemKind::Chart { .. }
                | vellum_doc::ItemKind::MindMap { .. }
                | vellum_doc::ItemKind::Kanban { .. } => {
                    self.widgets.push(
                        &mut list,
                        &self.camera,
                        item.id,
                        &self.projection,
                        theme,
                        // The engine and the font requests: every label a widget measures asks
                        // for the face it needs (VWEB's `widgets::Shaper`, QA-4).
                        self.text.shaper(),
                    );
                }
                _ => {
                    // The scene's own quad, in **this theme's** colour. `push_scene_item` would
                    // draw the payload `vellum-project` baked at projection time, which is
                    // `swatch(.., Theme::LIGHT)` by design ("a scene outlives a theme switch") —
                    // so a card would stay a white slab on a dark board. In light mode this is
                    // the identical colour at the identical rectangle.
                    let fill = vellum_project::project::swatch(projected, *theme);
                    list.push_quad(vellum_render::QuadInstance::solid(
                        self.camera.to_camera_relative(item.bounds.min),
                        [item.bounds.width() as f32, item.bounds.height() as f32],
                        fill,
                    ));
                    // A picture goes in the box `layout` gives it, which for a link card is a
                    // band at the top rather than the whole card. Drawing it over the card was
                    // both the stretch and most of the blur: a landscape photo squeezed into a
                    // portrait rectangle is smeared on one axis by however far the two aspects
                    // are apart.
                    if let Some(slot) = layout::picture(projected)
                        && let Some((texture, source)) = self.images.texture(&slot.hash)
                    {
                        let origin = self.camera.to_camera_relative(slot.rect.min);
                        // ⚠ **World units, not screen pixels.** The board view already
                        // carries the zoom in its clip transform, so multiplying here applies
                        // it twice: at a fitted 6% every picture was drawn at 6% of its own
                        // box, which is a handful of pixels and reads as "the images do not
                        // load". It is also why they were *blurry* rather than merely small —
                        // `Renderer::observe_detail` derives the demanded texels from
                        // `size / units_per_pixel`, and the board view's `units_per_pixel` is
                        // `1/zoom`, so a size already multiplied by the zoom asks for zoom²
                        // times too few texels and `resolve_detail` dutifully demotes the
                        // texture to its floor. One wrong multiplication, both symptoms.
                        let size = [slot.rect.width() as f32, slot.rect.height() as f32];
                        let uv = if slot.cover {
                            layout::cover_uv(source, (slot.rect.width(), slot.rect.height()))
                        } else {
                            vellum_render::UvRect::FULL
                        };
                        // Marked so the renderer's own residency knows it is on screen. The
                        // budget's eviction guard is `last_marked < frame`, so an unmarked
                        // texture is indistinguishable from one nobody has looked at in
                        // minutes.
                        self.renderer.textures_mut().mark(texture, 0.0);
                        list.push_image(
                            texture,
                            vellum_render::ImageInstance::new(origin, size, uv),
                        );
                    }
                    // The card's ↗ and its ▶, after the picture so they sit on top of the
                    // poster they overlap. Answers `false` for anything that is not a card
                    // with an address a browser can open — which is not a cue to draw the
                    // item some other way, it is the honest drawing of a card with nowhere
                    // to go.
                    self.badges.push(
                        &mut list,
                        &self.camera,
                        item.id,
                        &self.projection,
                        theme,
                    );
                }
            }
        }

        // Shape and queue every visible item's words.
        //
        // Queued here and flushed once, after the loop, rather than drawn in place. That
        // puts every block in front of every box — including a box that is in front of it on
        // the board. It is the one deliberate departure from `draw.rs`'s ordering, and it is
        // the cheap half of a trade: glyphs live in the **screen** view while quads live in
        // the board view, so drawing text in place ends the quad batch twice per item.
        let text_colour = palette.text;
        let muted = palette.text_muted;
        let dark = theme_mode::mode() == theme_mode::Mode::Dark;
        // The one kanban column header being typed into, if any — read once, not per label.
        let edited = caret::edited_field(&self.caret);
        for item in &visible {
            let Some(projected) = self.projection.get(item.id) else { continue };
            // The same guard the geometry loop applies, and it has to be here too: without
            // it a clipped item's words draw with no box under them, which is feedback 35's
            // sibling rule exactly. `draw.rs` checks in both of its passes for this reason.
            if vellum_project::frame::clipped_by_frame(projected, &self.projection) {
                continue;
            }
            // ⚠ **A widget's labels are many and are not `kind.text()`.** A table's cells, a
            // kanban's cards and a mind map's nodes live inside the item's own token, so the
            // `text()` accessor answers `None` for all four and their words would simply
            // never be drawn. Queued first, and with a real slot per label: the layout cache
            // keys on `(item, slot, …)`, and without the slot two cells with the same
            // geometry resolve to one entry and the second draws the first one's words.
            for label in self.widgets.text_slots(item.id, &self.projection, theme) {
                let top_left = self.camera.world_to_screen(label.rect.min);
                // A kanban column header with the caret in it shows its own words, not the
                // label's `"To do  3/5"`, as native does: the count must not sit inside the
                // words being typed. The generation is salted because the text cache reshapes
                // only when the generation moves — every keystroke moves it, but opening the
                // header does not, and the label shaped at this generation would stay.
                let field = match &edited {
                    Some((scene, slot, words)) if *scene == item.id && *slot == label.slot => {
                        Some(vellum_text::StyledText::plain(words.as_str()))
                    }
                    _ => None,
                };
                let (words, generation) = match &field {
                    Some(field) => (field, projected.generation ^ (1 << 63)),
                    None => (&label.text, projected.generation),
                };
                self.text.queue(
                    item.id,
                    label.slot,
                    generation,
                    words,
                    [top_left.x as f32, top_left.y as f32],
                    [label.rect.width() as f32, label.rect.height() as f32],
                    Some(label.font_size),
                    zoom,
                    label.color,
                    label.anchor,
                );
            }
            // ⚠ **A card's words are not `kind.text()` either**, and for the same reason a
            // widget's are not: `ItemKind::text()` answers `None` for `LinkPreview`, `Embed`
            // and `Document` — so 91 of the reference board's items drew as blank white
            // rectangles with a ↗ in the corner, and `layout::text_slot`'s card arm had never
            // once been called. Three blocks rather than one, because `push_layout` takes one
            // colour *and* one size per run and a card is a muted site name over a bold title
            // over a grey blurb.
            for block in card::blocks(projected, text_colour, muted) {
                let top_left = self.camera.world_to_screen(block.rect.min);
                self.text.queue(
                    item.id,
                    block.slot,
                    projected.generation,
                    &block.text,
                    [top_left.x as f32, top_left.y as f32],
                    [block.rect.width() as f32, block.rect.height() as f32],
                    Some(block.font_size),
                    zoom,
                    block.color,
                    block.anchor,
                );
            }
            // Answers `None` for every card kind, which is what makes the loop above the only
            // path a card's text has. Left as the early-out it already was.
            let Some(styled) = projected.item.kind.text() else { continue };
            // ⚠ **Not the item's own rectangle.** A sticky's words are inset by Miro's own
            // 8% and centred; a frame's name is small and sits *above* the frame; a card's
            // words start under its picture band. Using the box for all of them is what put a
            // sticky's text against its edges and a frame's name enormous across its middle.
            let Some(mut slot) = layout::text_slot(projected, text_colour, muted) else { continue };
            // ⚠ **Dark mode only.** Words are inked for the paper they are on, not for the
            // theme: a yellow sticky keeps dark words, an explicit `#1A1D1F` on the dark canvas
            // is lifted until it reads, and an explicit colour that already reads is untouched.
            // Light mode takes none of this, so a light board's text is exactly what it was.
            if dark {
                let is_frame = matches!(projected.item.kind, vellum_doc::ItemKind::Frame { .. });
                let explicit = if is_frame {
                    None
                } else {
                    projected.item.style.text_color.map(vellum_project::theme::convert)
                };
                let ground =
                    theme_mode::text_ground(projected, &self.projection, *theme, self.clear);
                slot.color = theme_mode::dark_text(explicit, is_frame, ground);
            }
            let top_left = self.camera.world_to_screen(slot.rect.min);
            // ⚠ The box is in **world** units, not screen pixels, and this is the whole bug
            // the first version had. Shaping with a world-unit font size against a
            // screen-pixel wrap width means the wrap width moves with the zoom while the
            // font size does not, so the text re-wraps at every zoom level and the block
            // visibly changes size and position as you scroll. Shape once in world space;
            // `push_layout`'s `scale` then magnifies the finished layout uniformly, which is
            // how `vellum-app` has always done it.
            let size = [slot.rect.width() as f32, slot.rect.height() as f32];
            // Real runs, not one flattened string. `vellum_project::runs::convert` is the
            // same conversion `vellum-app`'s painter makes, in the crate both front ends
            // share — so a bold span is bold in a browser for the same reason it is on the
            // Mac, and trap 10's guard (cosmic-text does not fall back to a family's regular
            // face, so a missing weight silently changes *typeface*) is applied once.
            let converted = vellum_project::runs::convert(styled);
            self.text.queue(
                item.id,
                // Slot 0: everything on this path has exactly one block. The structured
                // widgets are the only items with several, and they queue their own below.
                0,
                projected.generation,
                &converted,
                [top_left.x as f32, top_left.y as f32],
                size,
                slot.font_size,
                zoom,
                slot.color,
                slot.anchor,
            );
        }
        // The selection, and the marquee if one is being swept.
        //
        // ⚠ **In the board view, and stroked in *screen* pixels.** A ring holds its device
        // width while the item under it shrinks with the zoom, which is the whole reason
        // `SELECTION_RING_WIDTH` is its own constant on the desktop (feedback 32): at a
        // fitted camera a two-pixel ring is a band *around* a small item rather than an
        // outline *on* it, and the user asked for it thinner. A world-unit stroke is
        // invisible at 4% and a slab at 8x.
        //
        // ⚠ **Nothing is drawn for the drag itself.** The preview goes through
        // `Projection::moved`, so a dragged item's quads, text and bounds are *already* at
        // the dragged position — applying the offset here as well would move everything
        // twice, which is the mistake `EditState::moved_offset`'s own doc warns about.
        list.use_view(board);
        let ring_width = (SELECTION_RING_WIDTH as f32) / zoom;
        for ring in self.edit.rings(&self.projection) {
            let origin = self.camera.to_camera_relative(vellum_scene::WorldPoint::new(
                ring.centre.x - ring.size.0 / 2.0,
                ring.centre.y - ring.size.1 / 2.0,
            ));
            list.push_quad(
                vellum_render::QuadInstance::solid(
                    origin,
                    [ring.size.0 as f32, ring.size.1 as f32],
                    vellum_render::Rgba::TRANSPARENT,
                )
                .with_border(theme.accent, ring_width)
                .with_rotation(ring.rotation),
            );
        }
        if let Some(sweep) = self.edit.marquee() {
            let origin = self.camera.to_camera_relative(sweep.min);
            let size = [sweep.width() as f32, sweep.height() as f32];
            let mut wash = theme.accent;
            wash.a = 0.10;
            list.push_quad(
                vellum_render::QuadInstance::solid(origin, size, wash)
                    .with_border(theme.accent, ring_width),
            );
        }

        // The resize and rotate grips, after the rings and in the same board view.
        handles::push(
            &mut list,
            board,
            &self.camera,
            theme,
            &self.edit,
            &mut self.handles,
            &mut self.projection,
        );
        // The create gesture in flight — a placing box, a live pen stroke, the eraser's
        // sweep, a pending connector. ⚠ **This line is what stops the pen and the frame
        // appearing to do nothing until the button comes up** — feedback 7, 23 and 34, three
        // times, each written by somebody who had read the entry before it.
        tools::push_preview(&mut list, &self.camera, &self.tools, &self.projection, theme);

        list.use_view(screen);
        // ⚠ **The order of the next four lines is load-bearing.** `measure` reads
        // `TextLayer::placed`, which `flush` empties — so a caret measured after the flush
        // has nothing to measure against. The wash goes under the glyphs and the caret over
        // them, which is the only arrangement where selected text stays readable.
        caret::measure(&mut self.caret, &self.text, &self.projection, &self.camera);
        caret::push_selection(&self.caret, &mut list, theme.accent);
        self.text.flush(&self.device, &self.queue, self.renderer.atlas_mut(), &mut list);
        // Separate from the flush above, and it must stay separate: a fitted board is
        // entirely greeked, so folding this into a function that returns early when nothing
        // was shaped makes the one case it exists for the one case it never runs in.
        self.text.flush_greeked(&mut list);
        caret::push_caret(&self.caret, &mut list, theme.accent);
        self.text.retain_visible(&on_screen);
        self.strokes.retain_visible(&on_screen);
        self.shapes.retain_visible(&on_screen);
        self.widgets.retain_visible(&on_screen);
        // ⚠ **After** the list is built, never before. Eviction spares what was marked this
        // frame, and the marks happen while the list is built — so running it first makes
        // that guard vacuously true and lets it take a texture the list already references.
        // `vellum-app` moved this call for exactly that reason.
        self.images.enforce_budget(self.renderer.textures_mut());

        self.renderer.begin_frame();
        self.renderer.prepare(&self.device, &self.queue, &list);

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("velm") });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("board"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.msaa.view,
                    resolve_target: Some(&view),
                    depth_slice: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(vellum_project::theme::clear_color(self.clear)),
                        // Discard, not Store: the resolve is what is kept, and on a tile-based
                        // GPU the samples never leave tile memory.
                        store: wgpu::StoreOp::Discard,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                ..Default::default()
            });
            self.renderer.draw(&mut pass);
        }
        self.queue.submit(Some(encoder.finish()));
        self.queue.present(frame);
        // In the same task as the present, so the canvas comes back with this frame on it.
        if self.canvas_hidden {
            rest::show_canvas(true);
            self.canvas_hidden = false;
        }
    }
}
