// QA-VELM, QA-5 (docs/embed/qa-velm.md), low: in Open Bot Code's Tauri shell the Velm events
// reach every window, not only the main one.
//
// crates/tauri-shell/src/main.rs sends the core's `velm:*` events with
// `emit_to(MAIN_LABEL, "codebot://ipc", …)` (`velm::main_window_only`), and velm.rs and
// velm-host.md say only the main window gets them. But the renderer's shim
// (crates/tauri-shell/web/src/electron-shim.ts) subscribes with `__TAURI__.event.listen(name, cb)`,
// whose target defaults to `{ kind: "Any" }`, and Tauri 2.13's `emit_js_filter` hands an event to
// every webview's Any-target listeners whatever the emit's target (`match_any_or_filter`). So a
// chat window's shim receives `velm:changed` (status: port, pid, data folder; never the token),
// `velm:open-requested` and `velm:flush-requested`. No chat window subscribes today
// (`useVelmHostEvents` checks `mainWindow`), so nothing misbehaves; the stated rule is not enforced.
//
// An inspection test over the three sources (skipped when they are not on this machine):
// QA_OBC=<open-bot-code clone> (default ../open-bot-code-rust beside this clone) and the tauri
// crate in ~/.cargo/registry. A todo unless QA_STRICT=1.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const strict = process.env.QA_STRICT === '1';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const obc = process.env.QA_OBC || path.resolve(repo, '..', 'open-bot-code-rust');
const registry = path.join(os.homedir(), '.cargo', 'registry', 'src');
const tauri = fs.existsSync(registry)
  ? fs.readdirSync(registry).map((index) => path.join(registry, index, 'tauri-2.13.0')).find((dir) => fs.existsSync(dir))
  : undefined;
const files = {
  shim: path.join(obc, 'crates', 'tauri-shell', 'web', 'src', 'electron-shim.ts'),
  main: path.join(obc, 'crates', 'tauri-shell', 'src', 'main.rs'),
  shell: path.join(obc, 'crates', 'tauri-shell', 'src', 'shell.rs'),
  listener: tauri ? path.join(tauri, 'src', 'event', 'listener.rs') : '',
};
const missing = Object.values(files).filter((file) => !file || !fs.existsSync(file));

test('a velm:* event emitted to the main window reaches no other window', {
  skip: missing.length ? `not on this machine: ${missing.join(', ') || 'tauri-2.13.0'}` : false,
}, () => {
  // Fixed in OBC (re-checked by QA-VELM2, 2026-12-09): main.rs sends `velm::main_window_only`
  // channels through `shell::emit_to_main_window`, which is `emit_to(MAIN_LABEL, IPC_EVENT, …)`,
  // and the shim listens with `{ target: label }`, its own webview, so Tauri's Any-target rule
  // no longer hands a chat window the main window's events.
  const shim = fs.readFileSync(files.shim, 'utf8');
  const main = fs.readFileSync(files.main, 'utf8');
  const shell = fs.readFileSync(files.shell, 'utf8');
  const listener = fs.readFileSync(files.listener, 'utf8');
  const routedToMain = /main_window_only\(&channel\)[\s\S]{0,120}emit_to_main_window/.test(main);
  const mainOnly = /fn emit_to_main_window[\s\S]{0,400}emit_to\(\s*MAIN_LABEL\s*,\s*IPC_EVENT/.test(shell);
  const shimListensToAnyTarget = /event\.listen\(\s*"codebot:\/\/ipc"/.test(shim) && !/listen\(\s*"codebot:\/\/ipc"[^)]*target/.test(shim);
  const anyTargetGetsEverything = /\*target == EventTarget::Any \|\|/.test(listener);
  assert.ok(routedToMain && mainOnly, 'velm:* events are no longer sent to the main window only: re-read QA-5');
  assert.ok(
    !(shimListensToAnyTarget && anyTargetGetsEverything),
    'the shim listens with the default Any target, and Tauri gives Any-target listeners in every webview the events emitted to "main"',
  );
});
