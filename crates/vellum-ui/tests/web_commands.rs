//! The browser's command table, generated from this crate's, and kept from drifting.
//!
//! The web client (`web/palette.js`, Velm inside Open Bot Code's tab) lists every command the
//! desktop has — the `⌘K` palette and the keyboard-shortcut sheet — and it cannot link this
//! crate: `egui` has no business in the wasm bundle. So the table crosses as data. This file
//! writes `web/commands.js` from [`Command::ALL`], [`Menu`], [`Submenu`], the shortcuts, the
//! tools' keys and the availability rules, and **fails when the checked-in file differs** from
//! what the table says now, so a command added, renamed, rebound or regated here cannot leave
//! the browser behind.
//!
//! Regenerate after a change to the table:
//!
//! ```sh
//! VELM_WRITE_WEB_COMMANDS=1 cargo test -p vellum-ui --test web_commands
//! ```
//!
//! # Availability crosses as gates, and the gates are proven equal to the rules
//!
//! [`Command::availability`] is a `match`, which cannot be serialised. Each command's rule is
//! written here as an ordered list of gates — `board`, `selection ≥ n`, `unlocked`, … — each
//! with the sentence a failing gate gives, and `web/commands.js` evaluates the list the same
//! way: the first gate that fails is the reason. [`gates_reproduce_native_availability`]
//! evaluates every list against every combination of [`CommandContext`]'s fields and asserts
//! it answers exactly what the crate answers, reason for reason. A gate list that is wrong
//! anywhere fails here rather than greying the wrong row in a browser.
//!
//! It also writes `web/tests/fixtures/command-availability.json`: a deterministic sample of
//! contexts with the crate's own answers, which `web/tests/vp_view.test.mjs` runs the
//! JavaScript evaluator against — so the two evaluators are held to the same truth.

use std::fmt::Write as _;
use std::path::PathBuf;

use egui::{Key, KeyboardShortcut, Modifiers};
use vellum_ui::command::reason;
use vellum_ui::{Availability, Command, CommandContext, Entry, Menu, Submenu, Tool};

/// One condition a command needs, and the sentence it gives when the condition fails.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Gate {
    Board,
    Saved,
    Dirty,
    Undo,
    Redo,
    Clipboard,
    /// At least this many items selected.
    Selected(usize),
    /// Not every selected item locked.
    Unlocked,
    AnyLocked,
    AnyGroup,
    /// The system has not turned translucency off.
    NotOpaque,
}

impl Gate {
    fn token(self) -> String {
        match self {
            Self::Board => "board".to_owned(),
            Self::Saved => "saved".to_owned(),
            Self::Dirty => "dirty".to_owned(),
            Self::Undo => "undo".to_owned(),
            Self::Redo => "redo".to_owned(),
            Self::Clipboard => "clipboard".to_owned(),
            Self::Selected(n) => format!("selected:{n}"),
            Self::Unlocked => "unlocked".to_owned(),
            Self::AnyLocked => "anyLocked".to_owned(),
            Self::AnyGroup => "anyGroup".to_owned(),
            Self::NotOpaque => "notOpaque".to_owned(),
        }
    }

    fn holds(self, ctx: &CommandContext) -> bool {
        match self {
            Self::Board => ctx.board_open,
            Self::Saved => ctx.board_saved,
            Self::Dirty => ctx.dirty,
            Self::Undo => ctx.can_undo,
            Self::Redo => ctx.can_redo,
            Self::Clipboard => ctx.clipboard_has_content,
            Self::Selected(n) => ctx.selected >= n,
            Self::Unlocked => !ctx.all_locked,
            Self::AnyLocked => ctx.any_locked,
            Self::AnyGroup => ctx.any_group,
            Self::NotOpaque => !ctx.transparency_blocked,
        }
    }
}

/// `(gate, the sentence it gives)` in the order they are tried.
type Rule = Vec<(Gate, &'static str)>;

/// Every command's rule, written to reproduce [`Command::availability`] — and proven to by
/// [`gates_reproduce_native_availability`], not by reading.
fn rule(command: Command) -> Rule {
    use Command as C;
    use Gate as G;
    let board = (G::Board, reason::NO_BOARD);
    match command {
        C::NewBoard
        | C::OpenBoard
        | C::ImportFromMiro
        | C::CommandPalette
        | C::OpenSettings
        | C::KeyboardShortcuts
        | C::Documentation
        | C::About
        | C::ToggleLinkPreviews
        | C::ToggleAlignObjects => vec![],
        C::ToggleTranslucency => vec![(G::NotOpaque, reason::SYSTEM_OPAQUE)],
        C::SnapToGrid | C::FetchLinkPreviews => vec![board],
        C::Save => vec![board, (G::Dirty, reason::NOTHING_TO_SAVE)],
        C::Undo => vec![board, (G::Undo, reason::NOTHING_TO_UNDO)],
        C::Redo => vec![board, (G::Redo, reason::NOTHING_TO_REDO)],
        C::Paste => vec![board, (G::Clipboard, reason::EMPTY_CLIPBOARD)],
        C::StarBoard | C::DuplicateBoard | C::DeleteBoard => {
            vec![board, (G::Saved, reason::UNSAVED_BOARD)]
        }
        C::SaveAs
        | C::ExportPng
        | C::ExportPdf
        | C::ExportSvg
        | C::ExportCsv
        | C::ExportBackup
        | C::BoardHistory
        | C::CloseBoard
        | C::Find
        | C::SelectAll
        | C::ZoomIn
        | C::ZoomOut
        | C::ZoomToFit
        | C::ZoomActualSize
        | C::ToggleMinimap
        | C::TogglePropertiesPanel
        | C::GoToStartView
        | C::SetStartView
        | C::PresentationMode => vec![board],
        C::Cut | C::Copy | C::Duplicate | C::ZoomToSelection => {
            vec![board, (G::Selected(1), reason::NO_SELECTION)]
        }
        C::Delete
        | C::BringToFront
        | C::BringForward
        | C::SendBackward
        | C::SendToBack
        | C::Lock => vec![
            board,
            (G::Selected(1), reason::NO_SELECTION),
            (G::Unlocked, reason::LOCKED),
        ],
        C::Unlock => vec![board, (G::AnyLocked, reason::NOTHING_LOCKED)],
        C::Group => vec![board, (G::Selected(2), reason::NEEDS_TWO)],
        C::Ungroup => vec![board, (G::AnyGroup, reason::NO_GROUP)],
        C::AlignLeft
        | C::AlignCenterHorizontal
        | C::AlignRight
        | C::AlignTop
        | C::AlignMiddleVertical
        | C::AlignBottom => vec![
            board,
            (G::Selected(2), reason::NEEDS_TWO),
            (G::Unlocked, reason::LOCKED),
        ],
        C::DistributeHorizontally | C::DistributeVertically => vec![
            board,
            (G::Selected(3), reason::NEEDS_THREE),
            (G::Unlocked, reason::LOCKED),
        ],
    }
}

fn evaluate(rule: &Rule, ctx: &CommandContext) -> Availability {
    for (gate, why) in rule {
        if !gate.holds(ctx) {
            return Availability::Disabled(why);
        }
    }
    Availability::Enabled
}

/// Every combination of the fields availability reads: ten switches and four selection sizes.
fn every_context() -> Vec<CommandContext> {
    let mut out = Vec::new();
    for bits in 0u32..(1 << 10) {
        for selected in 0..=3 {
            let bit = |n: u32| bits & (1 << n) != 0;
            out.push(CommandContext {
                board_open: bit(0),
                board_saved: bit(1),
                board_starred: false,
                dirty: bit(2),
                can_undo: bit(3),
                can_redo: bit(4),
                clipboard_has_content: bit(5),
                selected,
                any_locked: bit(6),
                all_locked: bit(7),
                any_group: bit(8),
                spaces: 0,
                transparency_blocked: bit(9),
            });
        }
    }
    out
}

/// The key as `web/chrome.js` `shortcutLabel` reads it: `Mod+Shift+]`.
fn spec(shortcut: KeyboardShortcut) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let m = shortcut.modifiers;
    if m.command || m.mac_cmd {
        parts.push("Mod");
    } else if m.ctrl {
        parts.push("Ctrl");
    }
    if m.alt {
        parts.push("Alt");
    }
    if m.shift {
        parts.push("Shift");
    }
    let key = match shortcut.logical_key {
        Key::Plus => "+".to_owned(),
        Key::Minus => "-".to_owned(),
        Key::Comma => ",".to_owned(),
        Key::OpenBracket => "[".to_owned(),
        Key::CloseBracket => "]".to_owned(),
        Key::Delete => "Delete".to_owned(),
        Key::Backspace => "Backspace".to_owned(),
        other => {
            let name = other.name();
            assert!(
                name.len() == 1 && name.chars().all(|c| c.is_ascii_alphanumeric()),
                "{other:?} needs a spelling for the browser"
            );
            name.to_owned()
        }
    };
    parts.push(&key);
    parts.join("+")
}

fn tool_key(key: Key) -> String {
    let name = key.name();
    assert!(name.len() == 1, "{key:?} is not a single key");
    name.to_owned()
}

/// A JSON string literal (also a valid JavaScript one). This crate has no `serde_json`, and a
/// command label is plain text: quotes, backslashes and control characters are all it needs.
fn quoted(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn opt(text: Option<String>) -> String {
    text.map_or_else(|| "null".to_owned(), |t| quoted(&t))
}

/// The submenu a command is drawn in, by title, or `None`.
fn submenu_of(command: Command) -> Option<&'static str> {
    Submenu::ALL
        .into_iter()
        .find(|s| s.entries().contains(&Entry::Item(command)))
        .map(Submenu::title)
}

/// The commands in the order the menus draw them, `true` where a separator comes first.
///
/// A submenu's commands are listed where the submenu's row is, in its own order; the
/// separators *inside* a submenu belong to that submenu and do not draw a rule here.
fn menu_order(menu: Menu) -> Vec<(Command, bool)> {
    fn flatten(sub: Submenu, out: &mut Vec<Command>) {
        for entry in sub.entries() {
            match entry {
                Entry::Item(c) => out.push(*c),
                Entry::Sub(inner) => flatten(*inner, out),
                Entry::Separator | Entry::Heading(_) => {}
            }
        }
    }
    let mut out: Vec<(Command, bool)> = Vec::new();
    let mut rule_next = false;
    for entry in menu.entries() {
        let commands = match entry {
            Entry::Item(c) => vec![*c],
            Entry::Sub(sub) => {
                let mut inner = Vec::new();
                flatten(*sub, &mut inner);
                inner
            }
            Entry::Separator | Entry::Heading(_) => {
                rule_next = true;
                continue;
            }
        };
        for command in commands {
            out.push((command, rule_next && !out.is_empty()));
            rule_next = false;
        }
    }
    out
}

fn generate() -> String {
    let mut js = String::new();
    js.push_str(
        "// GENERATED from `vellum_ui::Command` by crates/vellum-ui/tests/web_commands.rs — do not edit.\n\
         // Regenerate: VELM_WRITE_WEB_COMMANDS=1 cargo test -p vellum-ui --test web_commands\n\
         //\n\
         // The desktop's command table as data, so the browser's palette (`palette.js`) and shortcut\n\
         // sheet list exactly the desktop's commands, labels, menus, keys and availability rules.\n\
         // `gates` are tried in order; the first that fails is the reason the row is greyed (the test\n\
         // proves them equal to `Command::availability` in every context). `shortcut` is the desktop's\n\
         // binding (`Mod` = ⌘ on a Mac, Ctrl elsewhere); which of them the browser binds is\n\
         // `palette.js`'s to say.\n\n",
    );
    let _ = writeln!(
        js,
        "/** The workspace's version — what the desktop's *About Velm* prints. */\n\
         export const VERSION = {};\n",
        quoted(env!("CARGO_PKG_VERSION"))
    );
    js.push_str("export const MENUS = Object.freeze([");
    js.push_str(&Menu::ALL.iter().map(|m| quoted(m.title())).collect::<Vec<_>>().join(", "));
    js.push_str("]);\n\n");

    js.push_str("export const COMMANDS = Object.freeze([\n");
    for command in Command::ALL {
        let gates = rule(*command)
            .iter()
            .map(|(gate, why)| format!("[{}, {}]", quoted(&gate.token()), quoted(why)))
            .collect::<Vec<_>>()
            .join(", ");
        let _ = writeln!(
            js,
            "  Object.freeze({{ id: {}, label: {}, menu: {}, sub: {}, shortcut: {}, alternate: {}, \
             toggle: {}, mutates: {}, gates: [{}] }}),",
            quoted(&format!("{command:?}")),
            quoted(command.label()),
            quoted(command.menu().title()),
            opt(submenu_of(*command).map(str::to_owned)),
            opt(command.shortcut().map(spec)),
            opt(command.alternate_shortcut().map(spec)),
            command.is_toggle(),
            command.mutates_board(),
            gates,
        );
    }
    js.push_str("]);\n\n");

    js.push_str(
        "/** Each menu's commands in the order the desktop draws them; `rule` = a separator above. */\n",
    );
    js.push_str("export const MENU_ORDER = Object.freeze({\n");
    for menu in Menu::ALL {
        let rows = menu_order(menu)
            .into_iter()
            .map(|(c, rule)| format!("[{}, {rule}]", quoted(&format!("{c:?}"))))
            .collect::<Vec<_>>()
            .join(", ");
        let _ = writeln!(js, "  {}: Object.freeze([{rows}]),", quoted(menu.title()));
    }
    js.push_str("});\n\n");

    js.push_str("/** The tools and their single keys (`vellum_ui::Tool`), for the shortcut sheet. */\n");
    js.push_str("export const TOOLS = Object.freeze([\n");
    for tool in Tool::ALL {
        let _ = writeln!(
            js,
            "  Object.freeze({{ id: {}, label: {}, key: {}, alternate: {} }}),",
            quoted(&format!("{tool:?}")),
            quoted(tool.label()),
            opt(tool.shortcut().map(tool_key)),
            opt(tool.alternate_shortcut().map(tool_key)),
        );
    }
    js.push_str("]);\n");
    js
}

/// A small deterministic sample of contexts with the crate's own answers, for the JS evaluator.
fn fixture() -> String {
    let contexts = every_context();
    // Every 61st context (61 is prime to 4 and to 1024, so the sample walks every field), plus
    // the empty context and the all-true one.
    let mut picked: Vec<CommandContext> = contexts.iter().step_by(61).copied().collect();
    picked.push(CommandContext::default());
    picked.push(CommandContext {
        board_open: true,
        board_saved: true,
        dirty: true,
        can_undo: true,
        can_redo: true,
        clipboard_has_content: true,
        selected: 3,
        any_locked: true,
        all_locked: false,
        any_group: true,
        ..CommandContext::default()
    });
    let mut text = String::from(
        "{\n  \"generatedBy\": \"crates/vellum-ui/tests/web_commands.rs\",\n  \"cases\": [\n",
    );
    for (index, ctx) in picked.iter().enumerate() {
        let _ = write!(
            text,
            "    {{\"context\": {{\"board\": {}, \"saved\": {}, \"dirty\": {}, \"undo\": {}, \
             \"redo\": {}, \"clipboard\": {}, \"selected\": {}, \"anyLocked\": {}, \
             \"allLocked\": {}, \"anyGroup\": {}, \"opaque\": {}}}, \"answers\": {{",
            ctx.board_open,
            ctx.board_saved,
            ctx.dirty,
            ctx.can_undo,
            ctx.can_redo,
            ctx.clipboard_has_content,
            ctx.selected,
            ctx.any_locked,
            ctx.all_locked,
            ctx.any_group,
            ctx.transparency_blocked,
        );
        let answers = Command::ALL
            .iter()
            .map(|c| {
                let value = match c.availability(ctx) {
                    Availability::Enabled => "true".to_owned(),
                    Availability::Disabled(why) => quoted(why),
                };
                format!("{}: {value}", quoted(&format!("{c:?}")))
            })
            .collect::<Vec<_>>()
            .join(", ");
        text.push_str(&answers);
        text.push_str("}}");
        text.push_str(if index + 1 < picked.len() { ",\n" } else { "\n" });
    }
    text.push_str("  ]\n}\n");
    text
}

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Compares a generated file with the one on disk, or writes it when asked to.
fn check_or_write(relative: &str, wanted: &str) {
    let path = repo().join(relative);
    if std::env::var_os("VELM_WRITE_WEB_COMMANDS").is_some() {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("the folder can be made");
        }
        std::fs::write(&path, wanted).expect("the generated file can be written");
        return;
    }
    let on_disk = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        on_disk == wanted,
        "{relative} is not what vellum_ui's command table says now. Regenerate it:\n  \
         VELM_WRITE_WEB_COMMANDS=1 cargo test -p vellum-ui --test web_commands"
    );
}

#[test]
fn gates_reproduce_native_availability_in_every_context() {
    let contexts = every_context();
    assert_eq!(contexts.len(), 4096);
    for command in Command::ALL {
        let rule = rule(*command);
        for ctx in &contexts {
            assert_eq!(
                evaluate(&rule, ctx),
                command.availability(ctx),
                "{command:?} in {ctx:?}"
            );
        }
    }
}

#[test]
fn every_command_has_a_browser_spelling() {
    // The generation itself asserts each key has a spelling; this pins a few readings.
    assert_eq!(spec(Command::CommandPalette.shortcut().unwrap()), "Mod+K");
    assert_eq!(spec(Command::BringToFront.shortcut().unwrap()), "Mod+Shift+]");
    assert_eq!(spec(Command::ToggleMinimap.shortcut().unwrap()), "Mod+Alt+M");
    assert_eq!(spec(Command::PresentationMode.shortcut().unwrap()), "Mod+Shift+P");
    assert_eq!(spec(Command::OpenSettings.shortcut().unwrap()), "Mod+,");
    assert_eq!(spec(Command::ZoomOut.shortcut().unwrap()), "Mod+-");
    assert_eq!(spec(Command::ZoomToFit.shortcut().unwrap()), "Mod+Shift+1");
    assert_eq!(spec(Command::Delete.shortcut().unwrap()), "Delete");
    assert_eq!(spec(Command::Delete.alternate_shortcut().unwrap()), "Backspace");
    let _ = Modifiers::NONE;
}

#[test]
fn the_menu_order_lists_every_command_once() {
    let mut seen = Vec::new();
    for menu in Menu::ALL {
        for (command, _) in menu_order(menu) {
            assert_eq!(command.menu(), menu, "{command:?}");
            assert!(!seen.contains(&command), "{command:?} twice");
            seen.push(command);
        }
    }
    assert_eq!(seen.len(), Command::ALL.len());
}

#[test]
fn web_commands_js_is_generated_from_the_table() {
    check_or_write("web/commands-table.js", &generate());
}

#[test]
fn the_availability_fixture_is_the_tables_own_answer() {
    check_or_write("web/tests/fixtures/command-availability.json", &fixture());
}
