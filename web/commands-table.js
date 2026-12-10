// GENERATED from `vellum_ui::Command` by crates/vellum-ui/tests/web_commands.rs — do not edit.
// Regenerate: VELM_WRITE_WEB_COMMANDS=1 cargo test -p vellum-ui --test web_commands
//
// The desktop's command table as data, so the browser's palette (`palette.js`) and shortcut
// sheet list exactly the desktop's commands, labels, menus, keys and availability rules.
// `gates` are tried in order; the first that fails is the reason the row is greyed (the test
// proves them equal to `Command::availability` in every context). `shortcut` is the desktop's
// binding (`Mod` = ⌘ on a Mac, Ctrl elsewhere); which of them the browser binds is
// `palette.js`'s to say.

/** The workspace's version — what the desktop's *About Velm* prints. */
export const VERSION = "1.1.0";

export const MENUS = Object.freeze(["Board", "Edit", "View", "Preferences"]);

export const COMMANDS = Object.freeze([
  Object.freeze({ id: "NewBoard", label: "New board", menu: "Board", sub: null, shortcut: "Mod+N", alternate: null, toggle: false, mutates: false, gates: [] }),
  Object.freeze({ id: "OpenBoard", label: "Open…", menu: "Board", sub: null, shortcut: "Mod+O", alternate: null, toggle: false, mutates: false, gates: [] }),
  Object.freeze({ id: "ImportFromMiro", label: "Import from Miro…", menu: "Board", sub: null, shortcut: null, alternate: null, toggle: false, mutates: false, gates: [] }),
  Object.freeze({ id: "Save", label: "Save", menu: "Board", sub: null, shortcut: "Mod+S", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"], ["dirty", "There are no unsaved changes"]] }),
  Object.freeze({ id: "SaveAs", label: "Save as…", menu: "Board", sub: null, shortcut: "Mod+Shift+S", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "StarBoard", label: "Star this board", menu: "Board", sub: null, shortcut: null, alternate: null, toggle: true, mutates: false, gates: [["board", "Open a board first"], ["saved", "Save the board first"]] }),
  Object.freeze({ id: "DuplicateBoard", label: "Duplicate board", menu: "Board", sub: null, shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"], ["saved", "Save the board first"]] }),
  Object.freeze({ id: "ExportPng", label: "PNG image…", menu: "Board", sub: "Export", shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "ExportPdf", label: "PDF…", menu: "Board", sub: "Export", shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "ExportSvg", label: "SVG…", menu: "Board", sub: "Export", shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "ExportCsv", label: "Spreadsheet (CSV)…", menu: "Board", sub: "Export", shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "ExportBackup", label: "Board backup (.velm)…", menu: "Board", sub: "Export", shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "BoardHistory", label: "History…", menu: "Board", sub: null, shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "DeleteBoard", label: "Delete board…", menu: "Board", sub: null, shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"], ["saved", "Save the board first"]] }),
  Object.freeze({ id: "CloseBoard", label: "Close board", menu: "Board", sub: null, shortcut: "Mod+W", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "Undo", label: "Undo", menu: "Edit", sub: null, shortcut: "Mod+Z", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"], ["undo", "Nothing to undo yet"]] }),
  Object.freeze({ id: "Redo", label: "Redo", menu: "Edit", sub: null, shortcut: "Mod+Shift+Z", alternate: "Mod+Y", toggle: false, mutates: false, gates: [["board", "Open a board first"], ["redo", "Nothing to redo"]] }),
  Object.freeze({ id: "CommandPalette", label: "Commands…", menu: "Edit", sub: null, shortcut: "Mod+K", alternate: null, toggle: false, mutates: false, gates: [] }),
  Object.freeze({ id: "Find", label: "Find…", menu: "Edit", sub: null, shortcut: "Mod+F", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "Cut", label: "Cut", menu: "Edit", sub: null, shortcut: "Mod+X", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:1", "Select something first"]] }),
  Object.freeze({ id: "Copy", label: "Copy", menu: "Edit", sub: null, shortcut: "Mod+C", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"], ["selected:1", "Select something first"]] }),
  Object.freeze({ id: "Paste", label: "Paste", menu: "Edit", sub: null, shortcut: "Mod+V", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["clipboard", "The clipboard is empty"]] }),
  Object.freeze({ id: "Duplicate", label: "Duplicate", menu: "Edit", sub: null, shortcut: "Mod+D", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:1", "Select something first"]] }),
  Object.freeze({ id: "Delete", label: "Delete", menu: "Edit", sub: null, shortcut: "Delete", alternate: "Backspace", toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:1", "Select something first"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "SelectAll", label: "Select all", menu: "Edit", sub: null, shortcut: "Mod+A", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "BringToFront", label: "Bring to front", menu: "Edit", sub: "Arrange", shortcut: "Mod+Shift+]", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:1", "Select something first"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "BringForward", label: "Bring forward", menu: "Edit", sub: "Arrange", shortcut: "Mod+]", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:1", "Select something first"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "SendBackward", label: "Send backward", menu: "Edit", sub: "Arrange", shortcut: "Mod+[", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:1", "Select something first"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "SendToBack", label: "Send to back", menu: "Edit", sub: "Arrange", shortcut: "Mod+Shift+[", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:1", "Select something first"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "Group", label: "Group", menu: "Edit", sub: "Arrange", shortcut: "Mod+G", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:2", "Select at least two items"]] }),
  Object.freeze({ id: "Ungroup", label: "Ungroup", menu: "Edit", sub: "Arrange", shortcut: "Mod+Shift+U", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["anyGroup", "Select a group"]] }),
  Object.freeze({ id: "Lock", label: "Lock", menu: "Edit", sub: "Arrange", shortcut: "Mod+Shift+L", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:1", "Select something first"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "Unlock", label: "Unlock", menu: "Edit", sub: "Arrange", shortcut: "Mod+Alt+L", alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["anyLocked", "Nothing in the selection is locked"]] }),
  Object.freeze({ id: "AlignLeft", label: "Align left", menu: "Edit", sub: "Arrange", shortcut: null, alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:2", "Select at least two items"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "AlignCenterHorizontal", label: "Align centre", menu: "Edit", sub: "Arrange", shortcut: null, alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:2", "Select at least two items"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "AlignRight", label: "Align right", menu: "Edit", sub: "Arrange", shortcut: null, alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:2", "Select at least two items"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "AlignTop", label: "Align top", menu: "Edit", sub: "Arrange", shortcut: null, alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:2", "Select at least two items"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "AlignMiddleVertical", label: "Align middle", menu: "Edit", sub: "Arrange", shortcut: null, alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:2", "Select at least two items"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "AlignBottom", label: "Align bottom", menu: "Edit", sub: "Arrange", shortcut: null, alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:2", "Select at least two items"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "DistributeHorizontally", label: "Distribute horizontally", menu: "Edit", sub: "Arrange", shortcut: null, alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:3", "Select at least three items"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "DistributeVertically", label: "Distribute vertically", menu: "Edit", sub: "Arrange", shortcut: null, alternate: null, toggle: false, mutates: true, gates: [["board", "Open a board first"], ["selected:3", "Select at least three items"], ["unlocked", "The selection is locked"]] }),
  Object.freeze({ id: "ZoomIn", label: "Zoom in", menu: "View", sub: null, shortcut: "Mod++", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "ZoomOut", label: "Zoom out", menu: "View", sub: null, shortcut: "Mod+-", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "ZoomToFit", label: "Zoom to fit", menu: "View", sub: null, shortcut: "Mod+Shift+1", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "ZoomToSelection", label: "Zoom to selection", menu: "View", sub: null, shortcut: "Mod+Shift+2", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"], ["selected:1", "Select something first"]] }),
  Object.freeze({ id: "ZoomActualSize", label: "Zoom to 100%", menu: "View", sub: null, shortcut: "Mod+0", alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "ToggleMinimap", label: "Minimap", menu: "View", sub: null, shortcut: "Mod+Alt+M", alternate: null, toggle: true, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "TogglePropertiesPanel", label: "Properties panel", menu: "View", sub: null, shortcut: "Mod+Alt+P", alternate: null, toggle: true, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "GoToStartView", label: "Go to start view", menu: "View", sub: null, shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "SetStartView", label: "Set start view here", menu: "View", sub: null, shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "PresentationMode", label: "Presentation mode", menu: "View", sub: null, shortcut: "Mod+Shift+P", alternate: null, toggle: true, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "OpenSettings", label: "Settings…", menu: "Preferences", sub: null, shortcut: "Mod+,", alternate: null, toggle: false, mutates: false, gates: [] }),
  Object.freeze({ id: "ToggleTranslucency", label: "Translucent chrome", menu: "Preferences", sub: null, shortcut: null, alternate: null, toggle: true, mutates: false, gates: [["notOpaque", "Turned off in the system's accessibility settings"]] }),
  Object.freeze({ id: "ToggleLinkPreviews", label: "Fetch link previews", menu: "Preferences", sub: null, shortcut: null, alternate: null, toggle: true, mutates: false, gates: [] }),
  Object.freeze({ id: "ToggleAlignObjects", label: "Align objects", menu: "Preferences", sub: null, shortcut: null, alternate: null, toggle: true, mutates: false, gates: [] }),
  Object.freeze({ id: "SnapToGrid", label: "Snap to grid", menu: "View", sub: "Grid", shortcut: null, alternate: null, toggle: true, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "FetchLinkPreviews", label: "Fill in link cards", menu: "View", sub: null, shortcut: null, alternate: null, toggle: false, mutates: false, gates: [["board", "Open a board first"]] }),
  Object.freeze({ id: "KeyboardShortcuts", label: "Keyboard shortcuts", menu: "Preferences", sub: null, shortcut: null, alternate: null, toggle: false, mutates: false, gates: [] }),
  Object.freeze({ id: "Documentation", label: "Documentation", menu: "Preferences", sub: null, shortcut: null, alternate: null, toggle: false, mutates: false, gates: [] }),
  Object.freeze({ id: "About", label: "About Velm", menu: "Preferences", sub: null, shortcut: null, alternate: null, toggle: false, mutates: false, gates: [] }),
]);

/** Each menu's commands in the order the desktop draws them; `rule` = a separator above. */
export const MENU_ORDER = Object.freeze({
  "Board": Object.freeze([["NewBoard", false], ["OpenBoard", false], ["ImportFromMiro", false], ["Save", true], ["SaveAs", false], ["StarBoard", true], ["DuplicateBoard", false], ["ExportPng", true], ["ExportPdf", false], ["ExportSvg", false], ["ExportCsv", false], ["ExportBackup", false], ["BoardHistory", true], ["DeleteBoard", true], ["CloseBoard", false]]),
  "Edit": Object.freeze([["Undo", false], ["Redo", false], ["CommandPalette", true], ["Find", false], ["Cut", true], ["Copy", false], ["Paste", false], ["Duplicate", false], ["Delete", false], ["SelectAll", false], ["BringToFront", true], ["BringForward", false], ["SendBackward", false], ["SendToBack", false], ["Group", false], ["Ungroup", false], ["Lock", false], ["Unlock", false], ["AlignLeft", false], ["AlignCenterHorizontal", false], ["AlignRight", false], ["AlignTop", false], ["AlignMiddleVertical", false], ["AlignBottom", false], ["DistributeHorizontally", false], ["DistributeVertically", false]]),
  "View": Object.freeze([["ZoomIn", false], ["ZoomOut", false], ["ZoomToFit", false], ["ZoomToSelection", false], ["ZoomActualSize", false], ["SnapToGrid", true], ["ToggleMinimap", false], ["TogglePropertiesPanel", false], ["FetchLinkPreviews", true], ["GoToStartView", true], ["SetStartView", false], ["PresentationMode", true]]),
  "Preferences": Object.freeze([["ToggleTranslucency", false], ["ToggleAlignObjects", false], ["ToggleLinkPreviews", false], ["OpenSettings", true], ["KeyboardShortcuts", true], ["Documentation", false], ["About", false]]),
});

/** The tools and their single keys (`vellum_ui::Tool`), for the shortcut sheet. */
export const TOOLS = Object.freeze([
  Object.freeze({ id: "Select", label: "Select", key: "V", alternate: null }),
  Object.freeze({ id: "Hand", label: "Hand", key: "H", alternate: null }),
  Object.freeze({ id: "Sticky", label: "Sticky note", key: "N", alternate: null }),
  Object.freeze({ id: "Text", label: "Text", key: "T", alternate: null }),
  Object.freeze({ id: "Shape", label: "Shape", key: "S", alternate: null }),
  Object.freeze({ id: "Pen", label: "Pen", key: "P", alternate: null }),
  Object.freeze({ id: "Eraser", label: "Eraser", key: "E", alternate: null }),
  Object.freeze({ id: "Connector", label: "Connector", key: "C", alternate: "L" }),
  Object.freeze({ id: "Frame", label: "Frame", key: "F", alternate: null }),
  Object.freeze({ id: "Table", label: "Table", key: null, alternate: null }),
  Object.freeze({ id: "Chart", label: "Chart", key: null, alternate: null }),
  Object.freeze({ id: "MindMap", label: "Mind map", key: null, alternate: null }),
  Object.freeze({ id: "Kanban", label: "Kanban board", key: null, alternate: null }),
  Object.freeze({ id: "Image", label: "Image", key: null, alternate: null }),
]);
