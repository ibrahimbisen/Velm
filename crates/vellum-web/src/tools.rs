//! The tool palette, and the gestures that make, draw and erase things.
//!
//! # What this is
//!
//! `edit.rs` gave the browser a selection, a move, a delete and an undo. This gives it the
//! other half of a board: a **create** gesture. A tool is armed from the page, a press
//! starts a placement, the drag previews it, and the release writes **one** undo step to
//! the document. It is `vellum_app::actions`' placing path — `default_size`,
//! `snapped_placement`, `place`, `commit_stroke`, `draw_connector_from`, `erase_at`,
//! `erase_objects_at`, `finish_erase` — together with `vellum_ui`'s four flyouts: the shape
//! picker, the pen's kind, width and colour, the eraser's mode and size, and the sticky pack.
//!
//! `web/tools.js` is the contract on the other side. Its `TOOL_GROUPS` and `MORE_TOOLS`
//! name fourteen ids and [`Tool::from_name`] answers those exact strings; its `EXPORTS`
//! table names `set_tool`, which is [`set_tool`] below, and its flyouts call the
//! `velm_set_*` exports at the bottom of this file.
//!
//! # The pure halves live in `tools/`, and they are tested
//!
//! `vellum-web` is `#![cfg(target_arch = "wasm32")]`, so nothing in *this* file is compiled
//! by `cargo test`. Every decision that does not need a board is therefore a module of its
//! own under `src/tools/` — the presets ([`pen`]), the picker ([`catalogue`]), the snapping
//! glue ([`snapping`]), the eraser's geometry ([`erase`]), a connector's two ends ([`wire`]),
//! the crate's one undo-grouping helper ([`undo`]) and the caret's blink ([`blink`]) — and
//! `crates/vellum-web/tests/tools_logic.rs` compiles those very files natively and runs
//! their tests. What is left here is wiring: lookups on the board, the writes, the draw
//! calls. [`velm_tool_report`] is still the check for that half, for the reason
//! `velm_edit_report` exists.
//!
//! # ⚠ One tool is refused, by name, and that is the honest answer
//!
//! `CLAUDE.md` feedback 36: *"never describe a gesture the user cannot perform."* **Image**
//! needs a file picker and a blob upload this tool layer does not drive (`pictures.js`
//! places pictures by paste and drop instead), and the desktop says the same thing in as
//! many words when its own Image tool is released. It answers `false` from [`set_tool`] and
//! is absent from [`tools_available`], so the palette can grey it with the reason rather
//! than arming a tool that does nothing.
//!
//! # ⚠ The preview and the created item are one decision
//!
//! A placing box is worked out — swept, then snapped — at the press and at every move, and
//! **stored on the gesture**; the painter draws it and the release writes it. Nothing
//! re-derives it in between, so a camera that moved between the last pointer sample and the
//! release cannot give the two different answers. *"a preview that disagrees with what it
//! previews is worse than none, because it is believed."* The pen goes further:
//! [`stroke_placement`] is what both the live tessellation and the committed item's centre
//! are derived from, so a stroke does not shift the instant the button comes up.
//!
//! # ⚠ A placing drag must draw while it is drawn
//!
//! This repository's most-repeated defect: state accumulated where the painter cannot see
//! it. The pen appeared to do nothing until release (feedback 7), then the frame did
//! (feedback 23), then an agent's prompt row did (feedback 34) — each written by somebody
//! who had read the previous entry. So the gesture lives in [`ToolState`], which is a
//! field on `Viewer`, and [`push_preview`] is one call the painter makes with a shared
//! borrow of it. There is no other copy of the in-flight state anywhere.
//!
//! # ⚠ The click floor is in device pixels, and this diverges from the desktop
//!
//! `vellum_app`'s `DRAG_TO_SIZE` is **8 world units**: a sweep smaller than that on either
//! axis is a click that wobbled, and the tool's default size is what was wanted. In a
//! browser that number is wrong at both ends, for the reason `edit.rs`'s `MOVE_FLOOR`
//! states outright — *"a slop expressed in world units is a different distance at every
//! zoom"*. On a board fitted at 4% one device pixel is twenty-five world units, so a tap
//! that wobbles three pixels sweeps seventy-five units on both axes and makes a 75×75
//! sticky instead of Miro's 199×228 — on a touchscreen, which is the device this port
//! exists for, on every tap. At 800% the inverse: a real drag of sixty-four device pixels
//! would still count as a click.
//!
//! So the threshold is 8 **device** pixels, divided by the zoom into world units
//! [`Gesture::Box::click_floor`] **at the press** and carried on the gesture. Captured
//! rather than recomputed so that a wheel zoom mid-gesture cannot give the preview and the
//! commit two different answers. The connector's floor ([`CONNECTOR_FLOOR_PIXELS`]) is the
//! same decision for the same reason.
//!
//! # ⚠ The undo group
//!
//! Trap 11, re-found three times: Loro's `group_start` answers `UndoGroupAlreadyStarted`
//! when a group is open, `group_end` merely clears the slot, there is no depth count, and
//! nothing else ever closes one. **One helper pairs begin and end** — [`undo::grouped`],
//! re-exported as `crate::edit::grouped`, for this file, `edit.rs`, `handles.rs` and
//! `caret.rs` (`style.rs` keeps a copy of its own for now) — and its closure is infallible,
//! so a `?` cannot escape between the two.
//!
//! The eraser is the one gesture here that holds a group **across** calls, exactly as the
//! desktop's does: it erases live, per dab, so a sweep you cannot see working is not a
//! sweep, and one ⌘Z still puts back everything one sweep took. The group opens on the
//! first dab that changes something and [`finish_erase`] closes it — from the release, and
//! from every way a sweep ends without one: `pointercancel`, a tool change, Escape, editing
//! being switched off, an undo or a delete arriving mid-sweep. Feedback 30's list, which is
//! the list of ways the desktop leaked this exact group.
//!
//! # ⚠ Reproject after every change
//!
//! [`resettle`] runs on every path out of a mutation including the failure one. A closure
//! that failed part way has usually already changed the document, and a stale projection
//! does not merely draw the old board — it **hit-tests** the old board, so clicks land
//! where items used to be. `Editor::edit`'s hardest-won line, said here for the third time
//! in this crate.
//!
//! # The flyouts' choices outlive the board
//!
//! The shape, the pen, the eraser's mode, the sticky colour and the two snapping switches
//! are properties of the **next** thing placed, never of anything on the board — the
//! desktop keeps them in its chrome, not in a document. Here they live in one cell beside
//! the viewer rather than on it ([`choices`]), so they survive a board switch, and so the
//! page can set them before the board has finished loading, exactly as `theme_mode` keeps
//! the theme.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use wasm_bindgen::prelude::*;

use vellum_doc::{Board, Color, ItemId as DocId, ItemKind, NewItem, Placement, StyledText};
use vellum_project::project::Projection;
use vellum_project::theme::Theme;
use vellum_render::{DrawList, QuadInstance, Rgba, ShapeStyle};
use vellum_scene::{Camera, ItemId as SceneId, ScreenPoint, WorldPoint, WorldRect};
use vellum_shapes::Shape;

pub(crate) mod blink;
pub(crate) mod catalogue;
pub(crate) mod cursor;
pub(crate) mod erase;
pub(crate) mod pen;
pub(crate) mod place;
pub(crate) mod snapping;
pub(crate) mod undo;
pub(crate) mod wire;

/// The desktop's relative snapping, from `vellum-project` (one derivation for both clients).
pub(crate) use vellum_project::snap;

pub use place::{Tool, decimate, stroke_placement, swept_placement};

use pen::{EraserMode, PenPreset};
use place::world_units;
use snap::Guide;
use snapping::Context;

/// How far a placing drag must travel on **both** axes before it sizes the item it makes,
/// in **device pixels**.
///
/// `vellum_app`'s `DRAG_TO_SIZE` is this number in world units. See the module header for
/// why that cannot be carried across unchanged, and note that the desktop's *value* does
/// survive: at 100% zoom the two are byte for byte the same threshold.
const CLICK_FLOOR_PIXELS: f64 = 8.0;

/// The shortest connector worth writing, in **device** pixels.
///
/// Two ends in the same place is not a connector, and silently making a one-unit one
/// leaves an invisible item on the board. In device pixels for [`CLICK_FLOOR_PIXELS`]'s
/// reason, and generously larger than it because a connector that lands on the item it
/// started from is worse than one that was refused. The desktop's floor is
/// `DRAG_TO_SIZE`, 8 world units; the two agree at 150% zoom.
pub(crate) const CONNECTOR_FLOOR_PIXELS: f64 = 12.0;

/// How thick a gesture's outline is drawn, in **device** pixels: `draw::SELECTION_WIDTH`.
///
/// The same shape as `SELECTION_RING_WIDTH` and for the same reason (feedback 32): an
/// outline that holds its device width reads as an outline at every zoom, where a
/// world-unit one is invisible at 4% and a slab at 8×. Two rather than one, because this
/// is a gesture in flight rather than a resting state — the desktop keeps 2.0 for exactly
/// the marquee, the placing preview and the pending connector.
pub(crate) const PREVIEW_WIDTH: f64 = 2.0;

/// One device pixel: `draw::HAIRLINE`, the edge a frame or a shape preview is drawn with.
const HAIRLINE: f64 = 1.0;

/// A sticky's corner radius, in world units: `draw::STICKY_RADIUS`.
const STICKY_RADIUS: f32 = 4.0;

// ---------------------------------------------------------------------------------------
// The flyouts' choices, the pointer, and what the page is told.
// ---------------------------------------------------------------------------------------

/// What the four flyouts and the two snapping switches have chosen.
///
/// See the module header for why this lives beside the viewer rather than on it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Choices {
    /// The shape the shape tool places — `ToolbarState::shape`, a rectangle until chosen.
    pub shape: Shape,
    /// The pen's kind, width and colour. The width is also the eraser's size: one number,
    /// one control, as on the desktop.
    pub pen: PenPreset,
    pub eraser: EraserMode,
    /// The sticky tool's colour — `ToolbarState::sticky` — or `None` for the palette's own
    /// yellow, which is what `background: None` means to every reader.
    pub sticky: Option<Color>,
    /// *Align objects* and *Snap to grid*.
    pub snapping: snapping::Settings,
}

impl Default for Choices {
    fn default() -> Self {
        Self {
            shape: Shape::Rectangle,
            pen: PenPreset::default(),
            eraser: EraserMode::default(),
            sticky: None,
            snapping: snapping::Settings::default(),
        }
    }
}

/// The page's last pointer event: where it was, and which modifiers were held.
///
/// ⚠ **Set by `web/tools.js` from window-capture listeners, which run before `input.rs`'s
/// own canvas listeners** — so a press reads the modifiers of the very event that pressed.
/// `input.rs` hands its hops ⇧ alone; ⌘ (which suspends snapping) and ⇧ for the eraser come
/// from here. And `input.rs` never reports a move with no button down, which is all a hover
/// is — the ports need one.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Pointer {
    /// The pointer in CSS pixels from the viewport's top-left, while it is over the canvas
    /// itself. `None` over the page's own chrome, off the window, or after a finger lifted —
    /// a touch has no hover.
    pub over: Option<(f64, f64)>,
    pub shift: bool,
    /// The platform's command key: ⌘ on a Mac, Ctrl elsewhere — the page decides which.
    pub command: bool,
    pub alt: bool,
}

thread_local! {
    static CHOICES: Cell<Choices> = Cell::new(Choices::default());
    static POINTER: Cell<Pointer> = const {
        Cell::new(Pointer { over: None, shift: false, command: false, alt: false })
    };
    /// The armed tool, mirrored for the one reader that cannot reach [`ToolState`]: the port
    /// gate in `handles::push`, which the frame loop calls without the tool state. Written
    /// only by [`ToolState::set_tool`] and [`ToolState::new`], so it cannot disagree with the
    /// field it mirrors.
    static ARMED: Cell<Tool> = const { Cell::new(Tool::Select) };
    /// The last sentence a gesture had for the page — `self.ok(..)` and `self.gap(..)` on
    /// the desktop. Taken by [`velm_take_tool_notice`], which `web/tools.js` polls.
    static NOTICE: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// The flyouts' choices as they stand.
#[must_use]
pub(crate) fn choices() -> Choices {
    CHOICES.with(Cell::get)
}

fn update_choices(change: impl FnOnce(&mut Choices)) {
    CHOICES.with(|cell| {
        let mut choices = cell.get();
        change(&mut choices);
        cell.set(choices);
    });
}

/// The page's last pointer event.
#[must_use]
pub(crate) fn pointer() -> Pointer {
    POINTER.with(Cell::get)
}

/// The armed tool, for a reader that cannot reach the tool state.
#[must_use]
pub(crate) fn armed() -> Tool {
    ARMED.with(Cell::get)
}

/// Tells the page something, in one sentence — the desktop's toast.
pub(crate) fn notify(message: impl Into<String>) {
    let message = message.into();
    log::info!("velm tools: {message}");
    NOTICE.with(|slot| {
        if let Ok(mut slot) = slot.try_borrow_mut() {
            *slot = Some(message);
        }
    });
}

// ---------------------------------------------------------------------------------------
// The gesture
// ---------------------------------------------------------------------------------------

/// The gesture in flight, if there is one.
///
/// Four shapes rather than one, because the four families genuinely differ in what they
/// accumulate: a box remembers two corners and where it will land, a stroke remembers a
/// path, an eraser remembers where it is (it writes as it goes), and a connector remembers
/// two points and resolves what is under them only at the release.
#[derive(Debug, Clone)]
enum Gesture {
    /// Sticky, text, shape, frame, table, chart, kanban, mind map.
    Box {
        tool: Tool,
        from: WorldPoint,
        to: WorldPoint,
        /// ⚠ Captured at the press. See the module header: recomputing it from the live
        /// zoom would let a wheel notch mid-drag give the preview and the commit two
        /// different answers about whether the gesture was a click.
        click_floor: f64,
        /// Where the item will land — swept, then snapped — and the guides that explain the
        /// snap. Worked out at the press and at every move; drawn by the painter and written
        /// by the release, so the two cannot disagree.
        placed: Placement,
        guides: Vec<Guide>,
    },
    /// The pen.
    Stroke { points: Vec<WorldPoint> },
    /// The eraser. Its dabs are written as they happen; this is only where the disc is.
    Erase { at: WorldPoint },
    /// The connector.
    Line { from: WorldPoint, to: WorldPoint, floor: f64 },
}

/// A box gesture at `from`–`to`, swept and snapped. `None` for a tool that makes no box.
fn box_gesture(
    tool: Tool,
    from: WorldPoint,
    to: WorldPoint,
    click_floor: f64,
    context: &Context,
) -> Option<Gesture> {
    let swept = swept_placement(tool, from, to, click_floor)?;
    let (placed, guides) = snapping::placement(swept, context);
    Some(Gesture::Box { tool, from, to, click_floor, placed, guides })
}

/// The armed tool, the gesture in flight, and the eraser's open sweep.
///
/// A field on `Viewer`, exactly as `EditState` is, and for the reason that module's header
/// gives: the gesture is a value the viewer owns rather than a second piece of page state
/// that could disagree with it.
#[derive(Debug)]
pub struct ToolState {
    tool: Tool,
    gesture: Option<Gesture>,
    /// Whether an eraser sweep is holding the undo group open — `ActiveState::erasing`.
    erasing: bool,
    /// The item count when the sweep first took a whole item — `erased_from` — so the
    /// sentence at the end counts what left the board, subtrees included.
    erased_from: Option<usize>,
    /// How many dabs of the sweep in flight changed the board, for [`velm_tool_report`].
    dabs: usize,
}

impl Default for ToolState {
    fn default() -> Self {
        Self::new()
    }
}

impl ToolState {
    /// A fresh tool layer, with Select armed — which is also what the port gate's mirror is
    /// reset to, so a board switch cannot leave it naming the last board's tool.
    #[must_use]
    pub fn new() -> Self {
        ARMED.with(|armed| armed.set(Tool::Select));
        Self { tool: Tool::Select, gesture: None, erasing: false, erased_from: None, dabs: 0 }
    }

    #[must_use]
    pub const fn tool(&self) -> Tool {
        self.tool
    }

    #[must_use]
    pub const fn is_placing(&self) -> bool {
        self.gesture.is_some()
    }

    /// Whether an eraser sweep is holding the undo group open across calls — native's
    /// `ActiveState::erasing`, the second half of `busy_with_a_group`. A background write (the
    /// link-card fill, `caret/panel.rs`) waits while this is true rather than closing the group,
    /// which would split the sweep into one undo step per dab. Armed but not sweeping is `false`.
    #[must_use]
    pub const fn is_erasing(&self) -> bool {
        self.erasing
    }

    /// The one writer of `tool`, so the mirror the painter reads cannot drift from it.
    fn set_tool(&mut self, tool: Tool) {
        self.tool = tool;
        ARMED.with(|armed| armed.set(tool));
    }

    /// Arms a tool. `false` when this build refuses it — see [`Tool::refusal`].
    ///
    /// ⚠ **Cancels whatever was in flight first.** Changing tool mid-sweep is one of the
    /// ways a gesture ends without a release (feedback 30, after Escape and a tab switch).
    /// The eraser's open group is closed by the caller, [`set_tool`], through
    /// [`finish_erase`], which needs the board this does not hold.
    pub fn arm(&mut self, tool: Tool) -> bool {
        if tool.refusal().is_some() {
            return false;
        }
        self.gesture = None;
        self.set_tool(tool);
        true
    }

    /// The gesture ended without a release — a second finger, `pointercancel`, the page
    /// being hidden, the tool being changed.
    ///
    /// Idempotent, and free when nothing is in flight. `CLAUDE.md` feedback 27's rule,
    /// which this repository has paid for on five separate gestures now: **give every way a
    /// gesture can end without a release a call to the function that closes it.** A placing
    /// preview writes nothing into the projection, so dropping it puts nothing back; an
    /// eraser sweep's group is closed by [`finish_erase`], which every caller of this runs.
    pub fn cancel(&mut self) {
        self.gesture = None;
    }

    /// A press at a world point. Answers whether the tool layer claimed it.
    ///
    /// `false` means "not mine" and the caller should offer the press to `handles.rs` and
    /// then `edit.rs` exactly as it does today. `true` covers **Hand**, which claims a press
    /// in order to create nothing: see [`Tool::claims_the_press`].
    ///
    /// `context` is what a placing box snaps against; the other tools ignore it.
    ///
    /// A live gesture is cancelled first, for the reason `EditState::press` does the same —
    /// a `pointerup` the browser swallowed, or a system gesture, leaves one behind, and
    /// layering a second on top of it would preview two placements at once.
    pub fn press(&mut self, at: WorldPoint, zoom: f64, context: &Context) -> bool {
        self.gesture = None;
        // ⚠ Belt and braces: `arm` already refuses a tool this build has not got, so a
        // refused tool cannot be in `self.tool` — but if one ever did get in, the arms below
        // would give it a preview for an item `kind_for_tool` declines to make.
        if self.tool.refusal().is_some() {
            return false;
        }
        if !self.tool.claims_the_press() {
            return false;
        }
        self.gesture = match self.tool {
            // The press is the stroke's first point, as on the desktop: a pen has to start
            // where the nib was put down.
            Tool::Pen => Some(Gesture::Stroke { points: vec![at] }),
            Tool::Eraser => Some(Gesture::Erase { at }),
            Tool::Connector => Some(Gesture::Line {
                from: at,
                to: at,
                floor: world_units(CONNECTOR_FLOOR_PIXELS, zoom),
            }),
            // Every box tool, and Hand — which makes no box, so `box_gesture` answers `None`
            // and the pointer move falls through to the camera.
            tool => box_gesture(tool, at, at, world_units(CLICK_FLOOR_PIXELS, zoom), context),
        };
        true
    }

    /// Whether the next press or move needs a snap context: a box tool is armed.
    #[must_use]
    pub(crate) fn snaps(&self) -> bool {
        self.tool.default_size().is_some()
    }

    /// The pointer moved with the button down. Answers whether the tool layer consumed it.
    ///
    /// `zoom` is the live one, and it is used only for the pen's decimation — which *must*
    /// read the live value, since it is a filter on what the hand is doing right now rather
    /// than a decision captured at the press.
    pub fn drag_to(&mut self, at: WorldPoint, zoom: f64, context: &Context) -> bool {
        match self.gesture.as_mut() {
            Some(Gesture::Box { tool, from, to, click_floor, placed, guides }) => {
                *to = at;
                if let Some(swept) = swept_placement(*tool, *from, at, *click_floor) {
                    (*placed, *guides) = snapping::placement(swept, context);
                }
                true
            }
            Some(Gesture::Stroke { points }) => {
                if decimate(points.last().copied(), at, zoom) {
                    points.push(at);
                }
                true
            }
            Some(Gesture::Erase { at: disc }) => {
                *disc = at;
                true
            }
            Some(Gesture::Line { to, .. }) => {
                *to = at;
                true
            }
            None => false,
        }
    }

    /// The button came up. Answers what to write, if anything.
    ///
    /// Deliberately a value rather than a call, exactly as `edit::Commit` is: a gesture ends
    /// in `input.rs` where the borrows are a pointer handler's, and the write needs
    /// `&mut Board`. Handing back a description keeps the decision and the write in two
    /// places that can each be read on their own.
    ///
    /// **The tool disarms here**, for everything that is not continuous, and it happens
    /// whether or not the release produced anything — a create tool that stayed armed after
    /// a refused gesture is a stray click away from making the item it just declined to.
    pub fn release(&mut self) -> Option<Create> {
        let gesture = self.gesture.take()?;
        if !self.tool.is_continuous() {
            self.set_tool(Tool::Select);
        }
        match gesture {
            Gesture::Box { tool, placed, .. } => Some(Create::Item { tool, placement: placed }),
            Gesture::Stroke { points } => Some(Create::Stroke { points }),
            Gesture::Erase { .. } => Some(Create::Erase),
            Gesture::Line { from, to, floor } => {
                // A tap rather than a drag: two ends in the same place is not a connector,
                // and silently making a one-unit one leaves an invisible item on the board.
                if (to.x - from.x).hypot(to.y - from.y) < floor {
                    notify(wire::TOO_SHORT);
                    return None;
                }
                Some(Create::Connector { from, to })
            }
        }
    }

    /// The guides the placing box is showing, for the painter.
    #[must_use]
    pub fn guides(&self) -> &[Guide] {
        match &self.gesture {
            Some(Gesture::Box { guides, .. }) => guides,
            _ => &[],
        }
    }
}

/// What a released gesture asks the document to do.
#[derive(Debug, Clone, PartialEq)]
pub enum Create {
    /// A box tool's item, at the placement the preview showed.
    Item {
        tool: Tool,
        placement: Placement,
    },
    Stroke {
        points: Vec<WorldPoint>,
    },
    /// The eraser's sweep is over: its dabs are already written, and its group closes.
    Erase,
    Connector {
        from: WorldPoint,
        to: WorldPoint,
    },
}

/// Whether an item may be erased at all: not locked, and not clipped out of the drawing by
/// a frame.
///
/// **Locked items survive** — a lock means "I did not mean to touch this", and an eraser is
/// exactly the accident it exists to survive. The desktop's object eraser applies this and
/// its *stroke* eraser does not, which is recorded in `docs/embed/vf1.md` as a desktop gap:
/// here both modes honour it. An item a frame has clipped away is not erasable either,
/// because something you cannot see must not be something you can destroy by sweeping over
/// where it is not.
fn erasable(projected: &vellum_project::project::Projected, projection: &Projection) -> bool {
    !projected.item.style.locked && !vellum_project::frame::clipped_by_frame(projected, projection)
}

/// What a dab of `radius` at `at` may reach: the R-tree's candidates, the index the painter
/// culls with. Their boxes are axis-aligned, so the real test is against the geometry, by
/// the caller.
fn under_dab(at: WorldPoint, radius: f64, projection: &Projection) -> Vec<SceneId> {
    let reach = WorldRect::from_corners(
        WorldPoint::new(at.x - radius, at.y - radius),
        WorldPoint::new(at.x + radius, at.y + radius),
    );
    projection.scene().query_rect(reach).map(|item| item.id).collect()
}

// ---------------------------------------------------------------------------------------
// What the painter needs.
//
// One call, one shared borrow, and every geometry decision below is the value the commit
// uses. See the module header on previews that disagree with what they preview.
// ---------------------------------------------------------------------------------------

/// How a placing preview is drawn. `vellum_app::draw::PlacingLook`, arm for arm.
///
/// Resolved from the tool **here** rather than in the painter, which draws the board and
/// knows nothing about a tool palette — which is what keeps `lib.rs`'s frame loop free of a
/// `match` on a tool.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Look {
    /// The frame's own fill with a hairline edge — a frame previews as the thing it will be.
    Frame,
    /// The note's colour: the sticky pack's choice, or the palette's own yellow.
    ///
    /// ⚠ **The chosen colour, where the desktop previews every note in the default yellow.**
    /// Recorded as a deliberate difference: the desktop's own rule is that a preview which
    /// disagrees with what it previews is worse than none, and a pink note previewed yellow
    /// is exactly that.
    Sticky(Option<Color>),
    /// The chosen shape: analytic where the form allows it, an accent ghost where it does
    /// not — the desktop's two arms.
    Shape(Shape),
    /// An accent wash, for everything whose final look is not known until it exists: a
    /// table, a chart, a kanban, a mind map and a text box are all laid out from content
    /// that does not exist yet, and a wash is honest about that where a fake grid would not
    /// be.
    Ghost,
}

/// The gesture in flight, as the painter wants it.
#[derive(Debug, Clone)]
pub enum Preview {
    Box {
        placement: Placement,
        look: Look,
    },
    /// The live stroke, in the pen's own width and colour — translucency included, so a
    /// highlighter previews as a highlighter.
    Stroke {
        points: Vec<vellum_doc::Point>,
        centre: WorldPoint,
        thickness: f64,
        color: Color,
    },
    Line {
        from: WorldPoint,
        to: WorldPoint,
    },
    /// The eraser's reach, under the pointer. Its dabs are already on the board.
    Erase {
        at: WorldPoint,
        radius: f64,
    },
}

impl ToolState {
    /// The gesture in flight, or `None`.
    ///
    /// Recomputed every frame rather than cached: a preview held between frames is state the
    /// painter reads and the gesture writes, which is one more thing that can go stale
    /// mid-drag — and all of this is a handful of arithmetic over at most a few hundred
    /// points. The placing box itself is *not* recomputed: it is the one stored on the
    /// gesture, which is what the release writes.
    #[must_use]
    pub fn preview(&self) -> Option<Preview> {
        let choices = choices();
        match self.gesture.as_ref()? {
            Gesture::Box { tool, placed, .. } => {
                let look = match tool {
                    Tool::Frame => Look::Frame,
                    Tool::Sticky => Look::Sticky(choices.sticky),
                    Tool::Shape => Look::Shape(choices.shape),
                    _ => Look::Ghost,
                };
                Some(Preview::Box { placement: *placed, look })
            }
            Gesture::Stroke { points } => {
                let (placement, relative) = stroke_placement(points)?;
                Some(Preview::Stroke {
                    points: relative,
                    centre: WorldPoint::new(placement.x, placement.y),
                    thickness: f64::from(choices.pen.width),
                    color: choices.pen.stroke_color(),
                })
            }
            Gesture::Erase { at } => {
                Some(Preview::Erase { at: *at, radius: choices.pen.eraser_radius() })
            }
            Gesture::Line { from, to, .. } => Some(Preview::Line { from: *from, to: *to }),
        }
    }
}

thread_local! {
    /// How many draw-list entries the last `push_preview` added — read by `velm_tool_report`
    /// and by nothing else. A `Cell` rather than a field on `ToolState` because the painter
    /// holds that by shared reference, and widening it to `&mut` for one counter would put a
    /// mutable borrow through the whole paint pass.
    static DREW: Cell<usize> = const { Cell::new(0) };
}

/// Draw whatever gesture is in flight, and the guides its snap found.
///
/// ⚠ **The list must be in the *board* view.** Everything below is in camera-relative world
/// units, because the board view's clip transform already carries the zoom — multiplying by
/// `camera.zoom()` here applies it twice, which at a fitted 6% draws every preview at 6% of
/// its own box. `shapes.rs` and the image arm in `lib.rs` both carry the same warning, the
/// second with the measurement that produced it.
///
/// The one thing that *is* divided by the zoom is a **stroke width**, for the opposite
/// reason: a hairline sized in world units is invisible at 4% and a slab at 8×.
///
/// `_projection` is unused since the placing box stopped being re-derived per frame; the
/// parameter stays so `lib.rs`'s call does not have to change.
pub fn push_preview(
    list: &mut DrawList,
    camera: &Camera,
    tools: &ToolState,
    _projection: &Projection,
    theme: &Theme,
) {
    let Some(preview) = tools.preview() else {
        DREW.with(|count| count.set(0));
        return;
    };
    let before = list.pushed();
    let zoom = camera.zoom();
    let outline = world_units(PREVIEW_WIDTH, zoom) as f32;
    let hairline = world_units(HAIRLINE, zoom) as f32;

    match preview {
        Preview::Box { placement, look } => {
            // ⚠ A `Placement` is a centre. The top-left comes from `placement_bounds`, the
            // function every item on the board is positioned by — `draw::push_placing`'s
            // own route.
            let rect = vellum_project::project::placement_bounds(&placement);
            let origin = camera.to_camera_relative(rect.min);
            let size = [(rect.max.x - rect.min.x) as f32, (rect.max.y - rect.min.y) as f32];
            match look {
                Look::Frame => {
                    list.push_quad(
                        QuadInstance::solid(origin, size, theme.frame_fill)
                            .with_border(theme.border, hairline),
                    );
                }
                Look::Sticky(colour) => {
                    let fill = colour.map_or(theme.sticky, vellum_project::theme::convert);
                    list.push_quad(
                        QuadInstance::solid(origin, size, fill).with_corner_radius(STICKY_RADIUS),
                    );
                }
                Look::Shape(shape) => {
                    let extent = vellum_shapes::Size::new(size[0], size[1]);
                    match shape.sdf_params(extent) {
                        Some(params) => list.push_shape(
                            &params,
                            [origin[0] + size[0] / 2.0, origin[1] + size[1] / 2.0],
                            &ShapeStyle {
                                fill: theme.surface,
                                border: theme.border,
                                border_width: hairline,
                                rotation: 0.0,
                                opacity: 1.0,
                            },
                        ),
                        // A form with no analytic path is drawn as a ghost rather than
                        // skipped: an empty preview is the bug this whole function exists
                        // to prevent.
                        None => push_ghost(list, theme, origin, size, hairline),
                    }
                }
                Look::Ghost => push_ghost(list, theme, origin, size, hairline),
            }
            // An accent outline on top of every look, at the marquee's weight: it says *this
            // is a gesture, not an item yet*, and keeps a note's own fill from being the only
            // thing on screen when the sweep is a few pixels across.
            list.push_quad(
                QuadInstance::solid(origin, size, Rgba::TRANSPARENT)
                    .with_border(theme.accent, outline),
            );
        }
        Preview::Stroke { points, centre, thickness, color } => {
            // Tessellated fresh every frame, with no cache. A live stroke is a few hundred
            // points and it changes on every one of them, so a cache keyed on anything
            // would miss every time and cost a hash lookup for the privilege.
            let coordinates: Vec<(f64, f64)> = points.iter().map(|p| (p.x, p.y)).collect();
            // ⚠ **The same band `strokes.rs` tessellates a committed stroke at**, so the
            // preview and the item it previews are flattened to the same tolerance and a
            // stroke does not visibly change shape at the moment the button comes up.
            let mesh = vellum_ink::Stroke::from_miro(&coordinates, Some(thickness))
                .render(vellum_ink::Lod::new(2f64.powi(vellum_project::look::lod_band(zoom))))
                .unwrap_or_else(|error| {
                    // Logged, not swallowed: "the pen draws nothing" and "the pen is not
                    // wired up" look identical on screen.
                    log::warn!("velm tools: previewing a stroke: {error}");
                    vellum_ink::Mesh::default()
                });
            if !mesh.indices.is_empty() {
                // The points are relative to the stroke's own centre — the same centre the
                // committed item will have — so the transform carries the board's absolute
                // extent and the vertices never do.
                let transform = list.meshes_mut().push_transform(vellum_render::MeshTransform::at(
                    camera.to_camera_relative(centre),
                ));
                let start = list.meshes().indices().len() as u32;
                // The colour the stroke is written in, converted the way `strokes.rs`
                // converts an explicit one — and made legible on a dark canvas by
                // `theme_mode::on_canvas`, the draw-time rule VA set for every explicit ink
                // (identity in light mode), so the preview is the stroke.
                let ink = crate::theme_mode::on_canvas(vellum_project::theme::convert(color));
                list.meshes_mut().push_ink(&mesh, ink, transform);
                let end = list.meshes().indices().len() as u32;
                if end > start {
                    list.push_meshes(start..end);
                }
            }
        }
        Preview::Line { from, to } => push_wire(list, camera, theme, from, to),
        Preview::Erase { at, radius } => {
            // ⚠ A web addition: the desktop draws no mark for its eraser. On a touchscreen
            // there is no cursor at all, and the reach changes with the Size row, so the disc
            // is the only way to see what a dab will take. Through the same analytic ellipse a
            // placed shape uses; a square here would read as a marquee.
            let origin = camera.to_camera_relative(WorldPoint::new(at.x - radius, at.y - radius));
            let side = (radius * 2.0) as f32;
            let extent = vellum_shapes::Size::new(side, side);
            if let Some(params) = Shape::Ellipse.sdf_params(extent) {
                list.push_shape(
                    &params,
                    [origin[0] + side / 2.0, origin[1] + side / 2.0],
                    &ShapeStyle {
                        fill: Rgba::TRANSPARENT,
                        border: theme.text_muted,
                        border_width: outline,
                        rotation: 0.0,
                        opacity: 1.0,
                    },
                );
            }
        }
    }
    push_guides(list, camera, theme, tools.guides());

    // ⚠ **What was actually pushed, not what was asked for.** `is_placing` says a gesture is
    // live and says nothing about whether anything reached the screen — and *that* is the
    // defect this application has now shipped three times (feedback 7 the pen, 23 the frame,
    // 34 the agent prompt). A fixture reading `is_placing` alone would have passed all three.
    DREW.with(|count| count.set(list.pushed().saturating_sub(before)));
}

/// The accent wash a preview falls back to when the finished item's look is not known.
/// `draw::push_ghost`.
fn push_ghost(list: &mut DrawList, theme: &Theme, origin: [f32; 2], size: [f32; 2], hairline: f32) {
    list.push_quad(
        QuadInstance::solid(origin, size, theme.accent.with_alpha(0.12))
            .with_border(theme.accent, hairline),
    );
}

/// The connector being drawn, as a straight accent line with a blob at each end.
/// `draw::push_pending_connector`.
///
/// Straight rather than routed: the route depends on what the two ends bind to, and that is
/// not decided until the release. Shared by the connector tool, a drag from a port, and an
/// end being re-attached (`handles.rs`), so all three draw the same line.
pub(crate) fn push_wire(
    list: &mut DrawList,
    camera: &Camera,
    theme: &Theme,
    from: WorldPoint,
    to: WorldPoint,
) {
    let zoom = camera.zoom();
    // `SELECTION_WIDTH * 1.5` in device pixels, so it holds its weight on screen.
    let width = world_units(PREVIEW_WIDTH * 1.5, zoom).max(0.01);
    let (dx, dy) = (to.x - from.x, to.y - from.y);
    let length = dx.hypot(dy);
    if length.is_finite() && length > 0.0 {
        // Rotation is about the quad's own centre — the convention the selection rings
        // already rely on — so the origin is the midpoint less half the extent.
        let origin = camera.to_camera_relative(WorldPoint::new(
            (from.x + to.x) / 2.0 - length / 2.0,
            (from.y + to.y) / 2.0 - width / 2.0,
        ));
        list.push_quad(
            QuadInstance::solid(origin, [length as f32, width as f32], theme.accent)
                .with_rotation(dy.atan2(dx) as f32),
        );
    }
    // A blob at each end, so it is visible where the line will attach even when the drag is
    // a few pixels long and the line is a smear.
    let blob = width * 2.5;
    for at in [from, to] {
        let origin =
            camera.to_camera_relative(WorldPoint::new(at.x - blob / 2.0, at.y - blob / 2.0));
        list.push_quad(
            QuadInstance::solid(origin, [blob as f32, blob as f32], theme.accent)
                .with_corner_radius((blob / 2.0) as f32),
        );
    }
}

/// A round grip: a connector port, or one end of a selected connector. `draw::push_ports`.
///
/// **Filled with the accent and ringed in the surface colour** — the inverse of a resize
/// grip, which is surface filled and accent ringed, so at a glance the dots are solid and
/// the handles hollow and which grip is under the pointer is answerable without aiming.
pub(crate) fn push_dot(list: &mut DrawList, camera: &Camera, theme: &Theme, at: WorldPoint) {
    let zoom = camera.zoom();
    let radius = world_units(f64::from(vellum_project::handle::PORT_RADIUS), zoom);
    let ring = world_units(PREVIEW_WIDTH, zoom) as f32;
    let side = (radius * 2.0) as f32;
    list.push_quad(
        QuadInstance::solid(
            camera.to_camera_relative(WorldPoint::new(at.x - radius, at.y - radius)),
            [side, side],
            theme.accent,
        )
        .with_corner_radius(side / 2.0)
        .with_border(theme.surface, ring),
    );
}

/// Miro's alignment guides — `draw::push_guides`: dashed, translucent, one device pixel.
///
/// The desktop draws these in the screen view. The dashes are worked out in device pixels
/// here too ([`snapping::guide_quads`], tested), then each is placed in the **board** view
/// at its world position with its size divided by the zoom — the same pixels, without a
/// view switch the frame loop in `lib.rs` would have to make for it.
pub(crate) fn push_guides(list: &mut DrawList, camera: &Camera, theme: &Theme, guides: &[Guide]) {
    if guides.is_empty() {
        return;
    }
    let zoom = camera.zoom();
    if !zoom.is_finite() || zoom <= 0.0 {
        return;
    }
    let colour = theme.accent.with_alpha(snapping::GUIDE_ALPHA);
    let viewport = camera.viewport();
    for guide in guides {
        let (a, b) = snapping::guide_ends(guide);
        let (a, b) = (camera.world_to_screen(a), camera.world_to_screen(b));
        for [x, y, w, h] in snapping::guide_quads(
            guide.axis,
            (a.x, a.y),
            (b.x, b.y),
            guide.gap.is_some(),
            (viewport.width, viewport.height),
        ) {
            let origin = camera.screen_to_world(ScreenPoint::new(x, y));
            list.push_quad(QuadInstance::solid(
                camera.to_camera_relative(origin),
                [(w / zoom) as f32, (h / zoom) as f32],
                colour,
            ));
        }
    }
}

// ---------------------------------------------------------------------------------------
// Document operations.
// ---------------------------------------------------------------------------------------

/// Rebuilds the projection from the document, logging rather than failing.
///
/// ⚠ **Called on every path out of a mutation, including the failure one.** See the module
/// header: a stale projection hit-tests the old board, so clicks land where items used to
/// be.
fn resettle(board: &Board, projection: &mut Projection) {
    if let Err(error) = projection.rebuild(board) {
        log::error!("velm tools: laying the board out again: {error}");
    }
}

/// Adds one item in one undoable step and answers its document id.
///
/// Grouped even though it is a single `add`, because a single `add` is several Loro
/// operations — the node, its placement, its kind — and without the group `⌘Z` would undo
/// a placement and leave an empty node behind.
pub(crate) fn add_one(
    board: &mut Board,
    projection: &mut Projection,
    kind: ItemKind,
    placement: Placement,
) -> Result<DocId, String> {
    let added = crate::edit::grouped(&mut *board, |board| {
        board.add(NewItem::new(kind, placement)).map_err(|error| error.to_string())
    });
    resettle(board, projection);
    added?
}

/// What each tool makes, with the flyouts' choices applied.
///
/// `None` for the tools that make nothing rectangular; the caller has already established
/// that a placement exists, and the two answer `Some` for exactly the same set — this pairs
/// them without either answering for the other, which is `place`'s own arrangement on the
/// desktop.
fn kind_for_tool(tool: Tool, choices: &Choices) -> Option<ItemKind> {
    match tool {
        // The sticky pack's colour, or `None` — which means "the board theme's default", not
        // "transparent", so an unchosen sticky is the same yellow one made on the Mac is.
        Tool::Sticky => {
            Some(ItemKind::Sticky { text: StyledText::default(), background: choices.sticky })
        }
        // The picker's shape — `ToolbarState::shape`, carried by name in the document's
        // token, which every reader decodes and degrades from.
        Tool::Shape => Some(ItemKind::Shape {
            form: catalogue::token(choices.shape),
            text: StyledText::default(),
        }),
        // The title is a placeholder, exactly as the desktop's is, and the caret opened on
        // the new frame selects it, so the first keystroke replaces it.
        Tool::Frame => Some(ItemKind::Frame {
            title: StyledText::plain("Frame"),
            order: None,
            speaker_notes: None,
        }),
        Tool::Table => Some(ItemKind::Table { model: encode_token(&default_table(), "table") }),
        Tool::Chart => Some(ItemKind::Chart { spec: encode_token(&default_chart(), "chart") }),
        Tool::Kanban => Some(ItemKind::Kanban { board: encode_token(&default_kanban(), "kanban") }),
        Tool::MindMap => Some(ItemKind::MindMap { model: default_mindmap_token() }),
        // ⚠ **Wordless on purpose, and only safe because there is a caret.** A text item is
        // *only* its words: with none it draws nothing at all. `pointer_up` drops a caret
        // into it the moment it exists, which is what makes placing and typing one flow
        // rather than two — and is the reason the placeholder every other kind carries would
        // be wrong here.
        Tool::Text => Some(ItemKind::Text { text: StyledText::default() }),
        Tool::Select | Tool::Hand | Tool::Pen | Tool::Eraser | Tool::Connector | Tool::Image => {
            None
        }
    }
}

/// One of the document's opaque tokens.
///
/// ⚠ **An empty string on failure, which every reader in both front ends degrades from.**
/// `widgets.rs` draws a placeholder for an empty token and says so in the console;
/// `shapes.rs` draws a rectangle. Losing the contents is bad and losing the *item* is
/// worse, which is the rule the whole document layer follows.
fn encode_token<T: serde::Serialize>(value: &T, what: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|error| {
        log::warn!("velm tools: a {what} would not encode ({error}); storing nothing");
        String::new()
    })
}

/// Miro's own insert: a 3 × 3 with a header row.
///
/// `vellum_app::table::default_table`. The header row is what makes a table read as a table
/// rather than as a grid of boxes.
fn default_table() -> vellum_table::Table {
    let mut table = vellum_table::Table::new(3, 3);
    table.set_header_rows(1);
    table
}

/// `vellum_app::chart::default_chart` — a two-series bar chart over four quarters.
fn default_chart() -> vellum_chart::ChartSpec {
    use vellum_chart::{ChartKind, ChartSpec, Dataset, Series};
    let data = Dataset::new(
        ["Q1", "Q2", "Q3", "Q4"],
        vec![
            Series::new("Actual", vec![12.0, 19.0, 15.0, 24.0]),
            Series::new("Target", vec![15.0, 15.0, 20.0, 20.0]),
        ],
    );
    ChartSpec::categorical(ChartKind::bar(), data)
}

/// `vellum_app::kanban::default_kanban` — three columns, six cards, one WIP limit.
///
/// Two cards against a limit of two: full, but not breached. A default that shipped already
/// over its own limit would read as an error state.
fn default_kanban() -> vellum_flow::Kanban {
    let mut board = vellum_flow::Kanban::new("Sprint");
    let todo = board.add_column("To do");
    let doing = board.add_column("Doing");
    let done = board.add_column("Done");
    let _ = board.set_wip_limit(doing, Some(2));
    for label in ["Measure the atlas", "Cull by band", "Fold the branches"] {
        let _ = board.add_card(todo, label);
    }
    for label in ["Shape the labels", "Route the connectors"] {
        let _ = board.add_card(doing, label);
    }
    let _ = board.add_card(done, "Pin the breakdown");
    board
}

/// A mind map's token: `vellum_app::mindmap::default_mindmap`'s tree, in the document's own
/// `MindMapModel` (`caret/model.rs`, the one definition the painter, the caret and the panel
/// decode with), with the default layout and connector shape written out as native writes them.
///
/// The **styling** is deliberately not copied. The desktop's default map paints white nodes
/// with a frost border and a teal root, from four constants in `vellum-app`; those are the
/// accent-dependent tokens `CLAUDE.md` records as living in five places of which three are
/// checked, and adding a sixth unchecked copy is worse than a map drawn in
/// `vellum_mindmap::NodeStyle`'s own defaults. What is lost is a fill and a border, not the
/// tree — and a map made here can be restyled on the desktop.
fn default_mindmap_token() -> String {
    use vellum_mindmap::{MindMap, Node};
    let mut map = MindMap::with_root(Node::new("Central idea"));
    let centre = map.root();
    for (title, leaves) in [
        ("Branch one", ["Detail", "Another detail"].as_slice()),
        ("Branch two", ["Detail"].as_slice()),
        ("Branch three", ["Detail", "Another detail"].as_slice()),
    ] {
        let Ok(parent) = map.add_child(centre, Node::new(title)) else { continue };
        for leaf in leaves {
            let _ = map.add_child(parent, Node::new(*leaf));
        }
    }
    let model = crate::caret::model::MindMapModel {
        map,
        kind: vellum_mindmap::LayoutKind::default(),
        connectors: vellum_mindmap::ConnectorShape::default(),
    };
    encode_token(&model, "mind map")
}

/// The item a connector end landed on, if one may take it: `draw_connector_from`'s `under`.
///
/// `hit_test_where`, never `hit_test` then a filter: `scene.rs` states the rule verbatim —
/// the predicate is applied *before* "topmost", so a rejected item is genuinely
/// transparent. The desktop filters afterwards, so a connector lying over a sticky
/// **swallows** the end and the sticky underneath never gets it; here it does. Rejected:
///
/// - **another connector** — `ConnectorEnd::target` names an item, and routing one to
///   another would need a point on a path rather than on a box;
/// - **an item a frame has clipped away** — something you cannot see must not be something
///   a line silently binds to.
///
/// Shared by the connector tool, a drag from a port and an end being re-attached
/// (`handles.rs`), so all three bind to the same things.
pub(crate) fn connectable_under(
    projection: &Projection,
    at: WorldPoint,
) -> Option<(DocId, Placement)> {
    let scene = projection.scene().hit_test_where(at, |id| {
        projection.get(id).is_some_and(|projected| {
            !matches!(projected.item.kind, ItemKind::Connector { .. })
                && !vellum_project::frame::clipped_by_frame(projected, projection)
        })
    })?;
    let projected = projection.get(scene)?;
    Some((projected.doc_id, projected.item.placement))
}

/// Writes a connector from `from` to `to` and answers its id and how many ends bound.
/// `vellum_app::draw_connector_from`.
///
/// `pinned` is a port: the item and the exact anchor the drag began on. A port sits
/// **outside** its item, so the hit test at `from` finds bare board, and the pinned item is
/// looked up by id instead — and looked up rather than trusted, so an item deleted mid-drag
/// degrades to a free end instead of a binding to nothing. The rules for each end are
/// [`wire::drawn`]'s, tested there.
pub(crate) fn add_connector(
    board: &mut Board,
    projection: &mut Projection,
    from: WorldPoint,
    to: WorldPoint,
    pinned: Option<(DocId, (f64, f64))>,
) -> Result<(DocId, usize), String> {
    // ⚠ **Scoped, and the shared reborrow is named.** `projection` arrives as `&mut`, so a
    // closure that reached for it directly would capture the mutable borrow and then be
    // alive across the write below.
    let (kind, own, bound) = {
        let view: &Projection = projection;
        let start_item = pinned
            .and_then(|(doc, _)| Some((doc, view.placement_of(doc)?)))
            .or_else(|| connectable_under(view, from));
        let end_item = connectable_under(view, to);
        wire::drawn(from, to, start_item, end_item, pinned)
    };
    add_one(board, projection, kind, own).map(|doc| (doc, bound))
}

// ---------------------------------------------------------------------------------------
// The eraser: live, per dab, inside one undo group for the whole sweep.
// ---------------------------------------------------------------------------------------

/// One dab of the eraser at `at` — `erase_at`, which hands over to `erase_objects_at` in
/// object mode. Answers whether the board changed.
///
/// The mode is the flyout's, **inverted while ⇧ is held** — read from the page's own
/// modifiers ([`Pointer`]), and through `EraserMode::with_shift`, so the flyout's hint and
/// the dab cannot disagree about what ⇧ does. The reach is the pen's width with a floor:
/// one number, one control, as on the desktop.
fn erase_dab(viewer: &mut crate::Viewer, at: WorldPoint) -> bool {
    let choices = choices();
    let radius = choices.pen.eraser_radius();
    let changed = match choices.eraser.with_shift(pointer().shift) {
        EraserMode::Stroke => erase_strokes(viewer, at, radius),
        EraserMode::Object => erase_objects(viewer, at, radius),
    };
    if changed {
        viewer.tools.dabs = viewer.tools.dabs.saturating_add(1);
        let crate::Viewer { board, projection, edit, push, .. } = viewer;
        edit.sync(projection);
        // Per dab, as the caret pushes per keystroke inside its own open group: a sweep is
        // live for everybody else on the board too. `Pusher::tick` refuses while a push is
        // out, so a fast sweep cannot stack requests.
        finish(true, board, push);
    }
    changed
}

/// Opens the sweep's undo group on the first dab that changes anything, and makes sure it
/// is still open on every dab after.
///
/// ⚠ **"Still open" is checked, not assumed.** Something outside this module that writes
/// mid-sweep — a paste, a style change from the panel — goes through `edit::grouped`, which
/// closes whatever group it finds open, *ours included*. Without the re-open here the rest of
/// the sweep would be written outside any group, one undo step per dab. `begin_undo_group`
/// is the question: it fails only when a group is open, and failing changes nothing. The
/// first dab goes through `undo::open` instead, which closes a *leaked* group rather than
/// joining it.
fn hold_sweep_group(tools: &mut ToolState, board: &mut Board) {
    if tools.erasing {
        let _ = board.begin_undo_group();
        return;
    }
    if let Err(error) = undo::open(board) {
        log::error!("velm tools: this sweep gets no undo step: {error}");
    }
    tools.erasing = true;
}

/// A dab of the **stroke** eraser: cuts the ink under it, splitting a stroke it crosses.
///
/// The desktop's rule for which strokes, with two differences recorded in
/// `docs/embed/vf1.md`: a **locked** stroke survives (the desktop's stroke eraser cuts it;
/// its object eraser does not, and a lock means the same thing to both), and so does a
/// stroke a frame has clipped out of sight. A cut stroke's pieces keep its **parent and
/// style**, where the desktop's become loose top-level strokes — a stroke inside a frame
/// that left the frame because part of it was erased would be a second, unrequested edit.
fn erase_strokes(viewer: &mut crate::Viewer, at: WorldPoint, radius: f64) -> bool {
    /// One stroke the dab crossed: what it was, its style, and the pieces that replace it.
    type Cut = (DocId, vellum_doc::Style, Vec<(ItemKind, Placement)>);
    let crate::Viewer { board, projection, tools, .. } = viewer;
    let mut cuts: Vec<Cut> = Vec::new();
    for scene in under_dab(at, radius, projection) {
        let Some(projected) = projection.get(scene) else { continue };
        let ItemKind::Ink { points, color, thickness } = &projected.item.kind else {
            // Only ink: whole items are the *other* mode.
            continue;
        };
        if !erasable(projected, projection) {
            continue;
        }
        let Some(pieces) =
            erase::cut(points, *color, *thickness, &projected.item.placement, (at.x, at.y), radius)
        else {
            continue;
        };
        cuts.push((projected.doc_id, projected.item.style.clone(), pieces));
    }
    if cuts.is_empty() {
        return false;
    }
    hold_sweep_group(tools, board);
    for (doc, style, pieces) in cuts {
        let parent = board.parent_of(doc);
        if let Err(error) = board.remove(doc) {
            log::warn!("velm tools: erasing {doc}: {error}");
            continue;
        }
        for (kind, placement) in pieces {
            let piece = NewItem::new(kind, placement).with_style(style.clone()).with_parent(parent);
            if let Err(error) = board.add(piece) {
                log::warn!("velm tools: keeping a piece of {doc}: {error}");
            }
        }
    }
    resettle(board, projection);
    true
}

/// A dab of the **object** eraser: removes whole items under it. `erase_objects_at`.
///
/// Candidates by box, as on the desktop; locked and clipped items survive, roots only —
/// `edit::removable_roots`, the rule `delete` uses, because `Board::remove` refuses an id
/// its own previous call took with a frame. The item count is noted on the first dab that
/// removes anything, so the sentence at the end counts what left the board, subtrees
/// included. The selection is cleared, as the desktop's is: whatever was selected may be
/// what just went.
fn erase_objects(viewer: &mut crate::Viewer, at: WorldPoint, radius: f64) -> bool {
    let crate::Viewer { board, projection, tools, edit, .. } = viewer;
    let hit: Vec<SceneId> = under_dab(at, radius, projection)
        .into_iter()
        .filter(|id| projection.get(*id).is_some_and(|projected| erasable(projected, projection)))
        .collect();
    let roots = crate::edit::removable_roots(board, projection, &hit);
    if roots.is_empty() {
        return false;
    }
    hold_sweep_group(tools, board);
    if tools.erased_from.is_none() {
        tools.erased_from = Some(board.item_count());
    }
    for id in roots {
        if let Err(error) = board.remove(id) {
            log::debug!("velm tools: erasing {id}: {error}");
        }
    }
    resettle(board, projection);
    edit.clear();
    true
}

/// Ends an eraser sweep: closes its undo group and says how many items left the board.
/// `finish_erase`.
///
/// ⚠ **Idempotent, and called from every way a sweep can end**, because each of them is a
/// way for the group to leak — the desktop's list, which it found one leak at a time:
/// the release ([`pointer_up`]), `pointercancel` and a second finger ([`pointer_cancel`]), a
/// new press after a lost release ([`pointer_down`]), a change of tool ([`set_tool`]),
/// Escape (`edit::velm_escape`), editing being switched off, an undo or a redo, and a
/// delete (`edit.rs`, through [`settle_sweep`]). A spare call costs a branch.
///
/// The sentence is the object eraser's only: a stroke cut takes one item and adds its
/// pieces, and "Erased 0 items" for a sweep that visibly erased ink would be false.
fn finish_erase(viewer: &mut crate::Viewer) {
    let crate::Viewer { board, tools, .. } = viewer;
    if !tools.erasing {
        return;
    }
    tools.erasing = false;
    board.end_undo_group();
    if let Some(before) = tools.erased_from.take() {
        let count = before.saturating_sub(board.item_count());
        if let Some(sentence) = erase::erased_notice(count) {
            notify(sentence);
        }
    }
}

/// Closes an open eraser sweep before something else writes — the desktop's `settle`, for
/// the half of it this module owns (the caret's is `caret::settle`).
///
/// The gesture itself is left alone: a finger still down keeps erasing, and its next dab
/// opens a fresh group, so the sweep becomes two undo steps rather than none.
pub(crate) fn settle_sweep(viewer: &mut crate::Viewer) {
    finish_erase(viewer);
}

// ---------------------------------------------------------------------------------------
// Snapping: what a gesture may align to, gathered once per pointer sample.
// ---------------------------------------------------------------------------------------

/// The snap context for a gesture right now, leaving out `moving`.
///
/// The desktop's `snapping`, `snap_candidates`, `snap_tolerance` and `grid_snap_step`
/// together. Candidates are **on screen only** — a guide to something off screen would be
/// drawn to nowhere — and never the dragged items themselves, which would match themselves
/// at a distance of zero and stop moving. ⌘ (Ctrl off a Mac) suspends both snaps for as
/// long as it is held.
///
/// The grid gate reads what the painter drew with: the board's pattern and the theme's
/// grid ink, which is `theme_mode`'s and follows the host's light or dark mode.
pub(crate) fn snap_context(viewer: &crate::Viewer, moving: &[SceneId]) -> Context {
    let settings = choices().snapping;
    let command = pointer().command;
    let zoom = viewer.camera.zoom();
    let grid = snapping::grid_step(
        settings.grid,
        command,
        viewer.background.pattern != vellum_doc::Pattern::Plain,
        crate::theme_mode::theme().grid.a,
        zoom,
    );
    let align = settings.align && !command;
    if !align && grid.is_none() {
        return Context::off();
    }
    let candidates = if align {
        viewer
            .projection
            .scene()
            .query_viewport(&viewer.camera)
            .filter(|item| !moving.contains(&item.id))
            .map(|item| item.bounds)
            .collect()
    } else {
        Vec::new()
    };
    Context { candidates, tolerance: snapping::tolerance(zoom), align, grid }
}

// ---------------------------------------------------------------------------------------
// The hops `input.rs` calls — one line each, so the file this module does not own stays
// almost unchanged, and so the decisions stay here where they can be read together.
// ---------------------------------------------------------------------------------------

/// A pointer went down on the canvas. Answers whether the **tool** layer claimed it.
///
/// `true` means the caller must **not** offer the press to `edit.rs`. That covers every
/// create tool and it covers **Hand**, which claims a press in order to leave the camera
/// pan as the only thing that happens.
///
/// ⚠ **Gated on `edit.enabled()`, which is the one switch.** Creating an item is editing,
/// and until the push half is trusted an edit in a tab is volatile — `edit.rs`'s header
/// makes the whole argument. With editing off this answers `false` for every tool, so
/// wiring it changes nothing about a read-only page.
pub fn pointer_down(viewer: &mut crate::Viewer, at: WorldPoint) -> bool {
    if !viewer.edit.enabled() {
        return false;
    }
    // A sweep whose release the browser swallowed is closed before anything new starts.
    finish_erase(viewer);
    let zoom = viewer.camera.zoom();
    let context = if viewer.tools.snaps() { snap_context(viewer, &[]) } else { Context::off() };
    if !viewer.tools.press(at, zoom, &context) {
        return false;
    }
    if viewer.tools.tool() == Tool::Eraser {
        // ⚠ **The caret settles before the first dab, not after it.** `input.rs` settles it
        // once this answers `true` — but the eraser writes *at the press*, and a caret still
        // holding its group would have that group closed by the sweep's `open`, and then
        // close the sweep's own group when it settled a moment later.
        crate::caret::settle(viewer);
        viewer.tools.dabs = 0;
        erase_dab(viewer, at);
    }
    true
}

/// The pointer moved with the button down. Answers whether the tool layer consumed it.
///
/// `false` when nothing is in flight — which is the common case, and the Hand tool's case,
/// so the caller falls through to the camera pan.
pub fn pointer_move(viewer: &mut crate::Viewer, at: WorldPoint) -> bool {
    if !viewer.tools.is_placing() {
        return false;
    }
    let zoom = viewer.camera.zoom();
    let context = if viewer.tools.snaps() { snap_context(viewer, &[]) } else { Context::off() };
    if !viewer.tools.drag_to(at, zoom, &context) {
        return false;
    }
    // Every sample is a dab, as on the desktop. Gated on editing for `pointer_up`'s reason:
    // the switch can go off mid-sweep, from another finger on the page's own control.
    if viewer.tools.tool() == Tool::Eraser && viewer.edit.enabled() {
        erase_dab(viewer, at);
    }
    true
}

/// The pointer came up. Writes whatever the gesture asks for, and answers whether the
/// document changed.
///
/// `true` also suppresses `input.rs`'s badge-opening tap, which is right: a gesture that
/// just made an item is not a request to open the page of whatever was underneath it.
pub fn pointer_up(viewer: &mut crate::Viewer) -> bool {
    let Some(what) = viewer.tools.release() else {
        // A connector too short to write, or nothing in flight. The sweep is closed either
        // way — `release` takes the gesture, so nothing later would.
        finish_erase(viewer);
        return false;
    };
    if matches!(what, Create::Erase) {
        let changed = viewer.tools.dabs > 0;
        viewer.tools.dabs = 0;
        finish_erase(viewer);
        return changed;
    }
    // ⚠ **Editing can be switched off *between* the press and the release, and this is the
    // only place that can refuse the write.** `velm_set_editing(false)` cancels `edit.rs`'s
    // gesture and knows nothing about this one, and on a touchscreen the sequence is
    // ordinary rather than exotic: one finger mid-drag on the canvas, another on the page's
    // own switch. Without this an item lands on a board whose editing was just turned off.
    //
    // `release` has already run, so the gesture is dropped and the tool disarmed exactly as
    // it would have been — the one thing left to refuse is the document write. That is
    // feedback 27's rule at the point where the gesture's *contract* ends rather than where
    // the pointer does.
    if !viewer.edit.enabled() {
        return false;
    }
    // ⚠ Kept from before the destructure, because the caret cannot be opened until it ends —
    // `caret::begin` wants the whole `Viewer`, and everything below holds four of its fields.
    let seeds_a_caret = matches!(
        what,
        Create::Item { tool: Tool::Sticky | Tool::Text | Tool::Shape | Tool::Frame, .. }
    );
    let choices = choices();
    let crate::Viewer { board, projection, edit, push, .. } = viewer;

    let outcome: Result<Option<DocId>, String> = match what {
        Create::Item { tool, placement } => match kind_for_tool(tool, &choices) {
            Some(kind) => add_one(board, projection, kind, placement).map(Some),
            // Unreachable today — `kind_for_tool` and `Tool::default_size` answer `Some` for
            // exactly the same set — and an early return rather than a panic, because
            // `panic = "abort"` on wasm turns a mistake here into a dead tab.
            None => Ok(None),
        },
        Create::Stroke { points } => match stroke_placement(&points) {
            Some((placement, relative)) => add_one(
                board,
                projection,
                ItemKind::Ink {
                    points: relative,
                    // The pen's own colour, translucency folded in — a highlighter is a
                    // translucent stroke, which is all the desktop's is too.
                    color: Some(choices.pen.stroke_color()),
                    thickness: f64::from(choices.pen.width),
                },
                placement,
            )
            .map(Some),
            // A stray click with the pen. Nothing is written and nothing is reported: this
            // is the behaviour `Tool::is_continuous` is built on, not a failure.
            None => Ok(None),
        },
        // Handled above, before the editing gate: a sweep's writes are already made.
        Create::Erase => Ok(None),
        Create::Connector { from, to } => match add_connector(board, projection, from, to, None) {
            Ok((doc, bound)) => {
                notify(wire::drawn_notice(bound));
                Ok(Some(doc))
            }
            Err(error) => Err(error),
        },
    };

    match outcome {
        Ok(Some(doc)) => {
            // ⚠ **After `resettle`, never before.** `scene_id` reads the projection, and the
            // projection does not know the new item until it has been rebuilt — which
            // `add_one` has already done by the time this runs.
            let placed = projection.scene_id(doc);
            if let Some(scene) = placed {
                edit.select_only(scene);
            }
            edit.sync(projection);
            let changed = finish(true, board, push);
            // ⚠ **The four kinds whose whole content is words**, and for `Tool::Text` it is
            // not a convenience: a text item with none draws nothing at all, so placing one
            // without a caret makes an invisible item. The desktop does the same thing for the
            // same reason, with the placeholder selected so the first keystroke replaces it.
            if seeds_a_caret && let Some(scene) = placed {
                crate::caret::begin(viewer, scene, true);
            }
            changed
        }
        Ok(None) => false,
        Err(error) => {
            log::error!("velm tools: {error}");
            false
        }
    }
}

/// Tells the push half there is something to send, and sends it this frame.
///
/// ⚠ **After the mutation and after the reprojection, never before** — `Pusher::note_edit`'s
/// own documentation states it: `tick` exports the board as it stands, so a `note_edit` that
/// ran first and a `tick` that ran before the write would send an empty delta and mark the
/// real edit acknowledged.
///
/// Silently nothing when there is no server behind this board: a static `board.bin` has
/// nowhere to push to, and that is the ordinary development case rather than an error.
pub(crate) fn finish(changed: bool, board: &Board, push: &mut Option<crate::push::Pusher>) -> bool {
    if changed && let Some(pusher) = push.as_mut() {
        pusher.note_edit();
        pusher.tick(board);
    }
    changed
}

/// The gesture ended without a release. Idempotent, and free when nothing is in flight.
///
/// Closes an eraser sweep as well — `pointercancel`, a second finger, the page hiding are
/// three of the ways the desktop leaked that group.
pub fn pointer_cancel(viewer: &mut crate::Viewer) {
    viewer.tools.cancel();
    viewer.tools.dabs = 0;
    finish_erase(viewer);
}

/// Escape's first rung, for this layer: drops a placing box or a pen stroke and closes an
/// eraser sweep. Answers whether there was anything to stop — `cancel_drag`'s pen and
/// eraser arms. A dropped stroke is gone; what a sweep already erased stays erased, and one
/// ⌘Z puts it back.
pub(crate) fn escape(viewer: &mut crate::Viewer) -> bool {
    let busy = viewer.tools.is_placing() || viewer.tools.erasing;
    pointer_cancel(viewer);
    busy
}

/// Escape's last rung: arms Select when a create tool is armed. Answers whether it did.
pub(crate) fn disarm(viewer: &mut crate::Viewer) -> bool {
    if viewer.tools.tool() == Tool::Select {
        return false;
    }
    finish_erase(viewer);
    viewer.tools.arm(Tool::Select)
}

// ---------------------------------------------------------------------------------------
// The exports the page calls.
// ---------------------------------------------------------------------------------------

/// The viewer, if the page has one and nothing further up the stack is holding it.
///
/// Every borrow is a **`try_`** borrow. `panic = "abort"` is set for every release profile
/// including `web`, so a `RefCell` collision here is not a caught panic and a line in the
/// console — it is a dead tab with nothing on screen and nothing in the log. `None` means
/// "not now", which for a button press is the right answer.
fn viewer() -> Option<Rc<RefCell<crate::Viewer>>> {
    crate::VIEWER.with(|slot| slot.try_borrow().ok().and_then(|held| held.clone()))
}

/// Arms a tool by the name `web/tools.js` calls it. `false` when it was not armed.
///
/// Three ways this answers `false`, and the page should treat all three the same way — the
/// button does not become pressed:
///
/// - the board is not ready, or a frame is holding the viewer;
/// - the name is not one of the fourteen;
/// - this build refuses the tool. See [`Tool::refusal`] and [`tools_available`], which is
///   the export a palette should grey its rows from at mount time rather than discovering
///   the refusal on a click.
///
/// ⚠ **Arming does not require editing to be on, and using the tool does.** The palette is
/// drawn on a read-only page too, and a tool that refused to arm there would say "this
/// build cannot draw" about a build that can — the honest thing to say is "this board is
/// not editable", which `can_edit()` already says. The gate is at
/// [`pointer_down`](self::pointer_down), which is one place rather than fifteen.
#[wasm_bindgen]
pub fn set_tool(name: &str) -> bool {
    let Some(tool) = Tool::from_name(name) else {
        log::warn!("velm tools: no tool called `{name}`");
        return false;
    };
    if let Some(why) = tool.refusal() {
        log::info!("velm tools: {} is not in this build — {why}", tool.name());
        return false;
    }
    let Some(held) = viewer() else { return false };
    let Ok(mut viewer) = held.try_borrow_mut() else { return false };
    // A change of tool mid-sweep is one of the ways a sweep ends without its release.
    finish_erase(&mut viewer);
    viewer.tools.arm(tool)
}

/// The armed tool's name.
///
/// ⚠ **The page must read this rather than remember what it last asked for.** A create tool
/// **disarms itself** the moment it has placed something — Miro's behaviour and the
/// desktop's, so that a stray click on a canvas where a stray click is otherwise free
/// cannot make an item nobody wanted. A palette that tracked its own state would go on
/// showing Sticky pressed while Select was actually armed, and the next drag would sweep a
/// marquee while the interface promised a note.
///
/// `"select"` before the board is ready, which is what a board opens in.
#[wasm_bindgen]
pub fn current_tool() -> String {
    viewer()
        .and_then(|held| held.try_borrow().ok().map(|viewer| viewer.tools.tool().name().to_owned()))
        .unwrap_or_else(|| armed().name().to_owned())
}

/// The tools this build will arm, space-separated.
///
/// ⚠ **This exists so the palette can be honest before it is pressed.** `CLAUDE.md`
/// feedback 36: *"never describe a gesture the user cannot perform"*, and *"a disabled
/// control with a tooltip naming what is missing is the house style"*. One of the fourteen
/// is refused here — see the module header — and without this the page would draw it
/// enabled and discover the refusal only on a click, which is the worse half of the same
/// mistake.
///
/// Space-separated rather than JSON, matching `velm_history_state` and `camera_report`: a
/// caller that splits on whitespace cannot be broken by a change of punctuation.
#[wasm_bindgen]
pub fn tools_available() -> String {
    Tool::ALL
        .iter()
        .filter(|tool| tool.refusal().is_none())
        .map(|tool| tool.name())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Why a tool is not in this build, or an empty string when it is.
///
/// The sentence a tooltip should carry. Separate from [`tools_available`] because a list
/// says *which* and this says *why*, and a page that had only the list would have to invent
/// the reason — which is how a build ends up apologising vaguely for something it could
/// have named.
#[wasm_bindgen]
pub fn tool_refusal(name: &str) -> String {
    Tool::from_name(name).and_then(Tool::refusal).unwrap_or("").to_owned()
}

/// The tool layer, as a string, for a fixture to read.
///
/// It exists for the reason `velm_edit_report` and `camera_report` exist: `input.rs` is
/// driven by DOM events, so the only way to verify a gesture end to end is to dispatch real
/// events at the real listeners and then ask what happened. Trap 9's lesson in a fourth
/// place — a fixture that calls the handler directly starts downstream of everything that
/// can go wrong between the browser and the handler, and stays green on a build where the
/// listener was never attached. (The decisions themselves are tested natively; see the
/// module header.)
///
/// `tool placing points erased items drawn`, space-separated:
///
/// - `tool` — what is armed *now*, which after a placement is `select`;
/// - `placing` — 1 while a gesture is in flight, so a fixture can photograph the **preview**
///   by stopping without releasing. That is the assertion feedback 7, 23 and 34 each needed
///   and did not have: a build that previewed nothing and a build that previewed correctly
///   are indistinguishable from the finished item alone;
/// - `points` — how many samples the pen has kept, which is what tells a working decimation
///   from a filter that is throwing the hand's movement away;
/// - `erased` — how many dabs of the sweep in flight have changed the board (the eraser
///   writes as it goes, so there is no "doomed but not yet removed" any more);
/// - `items` — the projection's item count, so a creation and an undo can each be measured
///   against it;
/// - `drawn` — how many draw-list entries the **last painted frame's** preview added, which
///   is the assertion `placing` cannot make: a gesture can be perfectly live and reach the
///   painter through nothing at all.
#[wasm_bindgen]
pub fn velm_tool_report() -> String {
    let Some(held) = viewer() else { return "select 0 0 0 0 0".to_owned() };
    let Ok(viewer) = held.try_borrow() else { return "select 0 0 0 0 0".to_owned() };
    let points = match viewer.tools.gesture.as_ref() {
        Some(Gesture::Stroke { points }) => points.len(),
        _ => 0,
    };
    format!(
        "{} {} {} {} {} {}",
        viewer.tools.tool().name(),
        u8::from(viewer.tools.is_placing()),
        points,
        viewer.tools.dabs,
        viewer.projection.len(),
        DREW.with(Cell::get)
    )
}

// ---------------------------------------------------------------------------------------
// The flyouts: shape, pen, eraser, sticky, and the two snapping switches.
//
// Each setter answers whether it took, and none of them needs the board: a choice is about
// the next thing placed (see the module header).
// ---------------------------------------------------------------------------------------

/// The shape picker's catalogue — every shape in `vellum_shapes::CATALOGUE`, in its order,
/// as JSON: `[{"index","label","group","key","path"}]`.
///
/// `path` is an SVG path for the tile's icon, traced from the **same outline the board
/// draws** (`catalogue::svg_path`) at `icon_size` CSS pixels, so a tile cannot show a shape
/// the board would draw differently. `group` is `"basic"` or `"flowchart"`; `key` is the
/// shortcut letter, or `null`. Read once by the page, the first time the picker opens.
#[wasm_bindgen]
pub fn velm_shape_catalogue(icon_size: f32) -> String {
    catalogue::json(icon_size)
}

/// The catalogue indices whose names match the picker's search, space-separated, in
/// catalogue order — `toolbar::matches`: trimmed, case-insensitive substring, and an empty
/// query matches everything. Here rather than re-implemented in the page so "rect" finds
/// what it finds on the desktop.
#[wasm_bindgen]
pub fn velm_shape_search(query: &str) -> String {
    vellum_shapes::CATALOGUE
        .iter()
        .enumerate()
        .filter(|(_, shape)| catalogue::matches(**shape, query))
        .map(|(index, _)| index.to_string())
        .collect::<Vec<_>>()
        .join(" ")
}

/// A bare shape key — `R` for the rectangle, `O` for the ellipse
/// (`vellum_ui::tool::SHAPE_SHORTCUTS`): chooses the shape and arms the shape tool. `false`
/// for any other key, so the page can let it fall through to the tool letters.
#[wasm_bindgen]
pub fn velm_shape_key(key: &str) -> bool {
    let mut chars = key.chars();
    let (Some(only), None) = (chars.next(), chars.next()) else { return false };
    let Some(shape) = catalogue::for_key(only) else { return false };
    update_choices(|choices| choices.shape = shape);
    set_tool(Tool::Shape.name())
}

/// The flyouts' fixed contents, as JSON, for the page to build them from once:
/// `{"pen":[{"name","label"}],"widths":[{"width","dot"}],"eraser":[{"name","label","hint"}],
/// "groups":[{"id","title"}]}` — [`pen::pickers_json`], tested there.
///
/// The labels, the eraser's hints (which name ⇧ in place) and the width tiles' dot radii are
/// `vellum_ui`'s, restated in `tools/pen.rs` and `tools/catalogue.rs` under test — the page
/// spells none of them. The colours are the board palette `web/tools.js` already carries.
#[wasm_bindgen]
pub fn velm_tool_catalogue() -> String {
    pen::pickers_json()
}

/// Chooses the shape tool's shape by its index in the catalogue, and arms the shape tool —
/// a pick from the picker is a request to place one, as on the desktop. `false` for an
/// index outside the catalogue.
#[wasm_bindgen]
pub fn velm_set_shape(index: usize) -> bool {
    let Some(shape) = catalogue::at(index) else { return false };
    update_choices(|choices| choices.shape = shape);
    set_tool(Tool::Shape.name())
}

/// The flyouts' state, as JSON, for the page to draw them from:
/// `{"shape","pen":{"kind","width","color"},"eraser","sticky","align","grid"}`.
///
/// `shape` is a catalogue index; `color` and `sticky` are `#rrggbb` (`sticky` is `""` for
/// the palette's own yellow); `kind` and `eraser` are the names the setters take.
#[wasm_bindgen]
pub fn velm_tool_settings() -> String {
    let choices = choices();
    serde_json::json!({
        "shape": catalogue::index_of(choices.shape).unwrap_or(0),
        "pen": {
            "kind": choices.pen.kind.name(),
            "width": choices.pen.width,
            "color": pen::hex(choices.pen.color),
        },
        "eraser": choices.eraser.name(),
        "sticky": choices.sticky.map(pen::hex).unwrap_or_default(),
        "align": choices.snapping.align,
        "grid": choices.snapping.grid,
    })
    .to_string()
}

/// Chooses the pen's kind — `"pen"`, `"marker"` or `"highlighter"` — which also resets its
/// width and its translucency to that kind's, exactly as the desktop's Tool row does.
#[wasm_bindgen]
pub fn velm_set_pen_kind(name: &str) -> bool {
    let Some(kind) = pen::PenKind::from_name(name) else { return false };
    update_choices(|choices| choices.pen = choices.pen.with_kind(kind));
    true
}

/// Chooses the pen's width, in world units — one of `PenPreset::WIDTHS`, the five tiles the
/// flyout shows. Also the eraser's size. `false` for any other number: the page offers the
/// five, and a width nobody can choose again is a state the flyout could not show.
#[wasm_bindgen]
pub fn velm_set_pen_width(width: f32) -> bool {
    if !pen::is_offered_width(width) {
        return false;
    }
    update_choices(|choices| choices.pen.width = width);
    true
}

/// Chooses the pen's colour, `#rrggbb`. The kind's translucency is kept: a highlighter
/// stays a highlighter in every colour.
#[wasm_bindgen]
pub fn velm_set_pen_color(hex: &str) -> bool {
    let Some(color) = pen::parse_hex(hex) else { return false };
    update_choices(|choices| choices.pen.color = color);
    true
}

/// Chooses the eraser's mode — `"strokes"` or `"objects"`.
#[wasm_bindgen]
pub fn velm_set_eraser_mode(name: &str) -> bool {
    let Some(mode) = EraserMode::from_name(name) else { return false };
    update_choices(|choices| choices.eraser = mode);
    true
}

/// Chooses the sticky tool's colour, `#rrggbb`, or `""` for the palette's own yellow, and
/// arms the sticky tool — a pick from the pack is a request to place one.
#[wasm_bindgen]
pub fn velm_set_sticky_color(hex: &str) -> bool {
    let sticky = if hex.trim().is_empty() {
        None
    } else {
        match pen::parse_hex(hex) {
            Some(color) => Some(color),
            None => return false,
        }
    };
    update_choices(|choices| choices.sticky = sticky);
    set_tool(Tool::Sticky.name())
}

/// The two snapping switches, `"align grid"` as `1`s and `0`s.
#[wasm_bindgen]
pub fn velm_snap_settings() -> String {
    let settings = choices().snapping;
    format!("{} {}", u8::from(settings.align), u8::from(settings.grid))
}

/// Sets *Align objects* and *Snap to grid*. Says the desktop's sentence when *Align
/// objects* changes, since that one switch changes how every drag feels.
#[wasm_bindgen]
pub fn velm_set_snapping(align: bool, grid: bool) {
    let before = choices().snapping;
    update_choices(|choices| choices.snapping = snapping::Settings { align, grid });
    if before.align != align {
        notify(snapping::align_notice(align));
    }
}

/// The page's last pointer event, from `web/tools.js`'s window-capture listeners: where it
/// is in **CSS** pixels from the viewport's top-left (when `over` the canvas), and the three
/// modifiers. See [`Pointer`] for why this exists beside `input.rs`.
#[wasm_bindgen]
pub fn velm_pointer_state(x: f64, y: f64, over: bool, shift: bool, command: bool, alt: bool) {
    let over = (over && x.is_finite() && y.is_finite()).then_some((x, y));
    POINTER.with(|cell| cell.set(Pointer { over, shift, command, alt }));
}

/// The last sentence a gesture had for the page, once — `""` when there is none. Polled by
/// `web/tools.js`, which shows it where the page shows its own notices.
#[wasm_bindgen]
pub fn velm_take_tool_notice() -> String {
    NOTICE
        .with(|slot| slot.try_borrow_mut().ok().and_then(|mut slot| slot.take()))
        .unwrap_or_default()
}
