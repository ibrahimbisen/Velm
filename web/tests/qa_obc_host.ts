// QA-VELM: Open Bot Code's own host half of protocol 1 (stream VD), unchanged, in a bare page:
// connectVelmFrame (velm-frame.ts), the message builders (velm-embed-protocol.ts) and the theme read
// from OBC's real brand tokens (velm-theme.ts). Only the Solid page around it (velm-session.ts) is left
// out; its protocol calls are repeated here one to one (hello -> init, theme watch -> setTheme).
// Bundled by qa_wkwebview.mjs / qa_electron.mjs with the OBC clone's esbuild; the OBC path is the
// `OBC` define below.
import { connectVelmFrame } from "OBC/src/renderer/src/features/velm/velm-frame";
import { velmEmbedOrigin, velmFrameUrl } from "OBC/src/renderer/src/features/velm/velm-embed-protocol";
import { readVelmTheme, watchVelmTheme } from "OBC/src/renderer/src/features/velm/velm-theme";

interface Config { token: string; apiBase: string; scheme?: "dark" | "light"; board?: string | null; debug?: boolean; files?: boolean }
const config = JSON.parse(decodeURIComponent(location.hash.slice(1))) as Config;
document.documentElement.dataset.codebotColorScheme = config.scheme ?? "dark";
const origin = velmEmbedOrigin(location);
const frame = document.createElement("iframe");
frame.id = "velm";
frame.title = "Velm";
const hostLog: Record<string, unknown>[] = [];
const sentLog: Record<string, unknown>[] = [];
const savedFiles: { name: string; mime: string; size: number; text: string }[] = [];
Object.assign(window, { hostLog, sentLog, savedFiles });

// A passive observer for the test: records what Velm posts; never answers.
addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow) return;
  const data = event.data;
  if (!data || typeof data !== "object") return;
  const copy: Record<string, unknown> = { ...data, at: Math.round(performance.now()) };
  if (copy.bytes instanceof ArrayBuffer) copy.bytes = `[${copy.bytes.byteLength} bytes]`;
  hostLog.push(copy);
});

let connection = { token: config.token, apiBase: config.apiBase };
let errors = 0;
if (origin === null) throw new Error("opaque origin: VD's page would show 'Velm is not available'");
const bridge = connectVelmFrame(() => frame.contentWindow, origin, {
  hello: (supported) => {
    if (supported) {
      const theme = readVelmTheme();
      sentLog.push({ type: "velm:init", theme });
      bridge.init(connection, theme);
    }
  },
  ready: () => undefined,
  state: () => undefined,
  // velm-session.ts: the first unauthorized / api-unreachable gets a new init.
  error: (error) => {
    if ((error.code === "unauthorized" || error.code === "api-unreachable") && errors++ === 0) bridge.init(connection, readVelmTheme());
  },
  openLink: (url) => hostLog.push({ type: "host:open-link", url }),
  presentation: (active) => hostLog.push({ type: "host:presentation", active }),
  // As the app ships (Electron and Tauri both have `window.codebot.velm.saveFile`): with a save
  // call the frame says `files: "host"` in `velm:init` and answers `velm:save-file` (QA-2). The
  // test keeps the bytes instead of opening a save panel. `files: false` is a host without one.
  ...(config.files === false
    ? {}
    : {
        saveFile: async (file: { name: string; mime: string; bytes: ArrayBuffer } | null) => {
          if (!file) return { saved: false as const };
          savedFiles.push({ name: file.name, mime: file.mime, size: file.bytes.byteLength, text: new TextDecoder().decode(file.bytes.slice(0, 4096)) });
          return { saved: true as const };
        },
      }),
});
watchVelmTheme((theme) => {
  sentLog.push({ type: "velm:set-theme", theme });
  bridge.setTheme(theme);
});
Object.assign(window, {
  hostBridge: bridge,
  hostReadTheme: () => readVelmTheme(),
  hostSetScheme: (scheme: "dark" | "light") => {
    document.documentElement.dataset.codebotColorScheme = scheme;
  },
  hostSetConnection: (next: { token: string; apiBase: string }) => {
    connection = next;
    return bridge.init(connection, readVelmTheme());
  },
  // Only for messages VD's page never sends (new-board, show-library): the test marks where it uses it.
  hostSend: (type: string, fields: Record<string, unknown> = {}) =>
    frame.contentWindow?.postMessage({ ...fields, type, protocol: 1 }, origin),
});
frame.src = velmFrameUrl(location.href, config.board ?? null) + (config.debug ? "&debug=1" : "");
document.body.append(frame);
