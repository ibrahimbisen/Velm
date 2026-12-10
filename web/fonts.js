// The machine's own faces for the scripts and emoji Inter lacks, in the browser (QA-4).
//
// A tab's text engine holds Inter and nothing else: it cannot see the fonts the desktop draws
// Arabic, Hebrew, Chinese, Japanese, Korean, Thai, Devanagari and emoji with, so those drew as
// NO GLYPH boxes. velmd runs on the same machine and serves them (`vellum_text::fallback` has
// the whole exchange; the routes are velmd's):
//
//   velm_font_wants()          -> what the board's words need: [{chars, bold}], each character
//                                 once per weight, ever (a Latin board: always [])
//   GET /api/v1/fonts?chars=…&bold=0|1
//                              -> {faces: [{id, family, weight, italic, drawn, bytes}]}: the faces
//                                 the desktop draws those characters with, as few as cover them
//   velm_font_claim(id)        -> true the first time a face is named: fetch it
//   GET /api/v1/fonts/{id}     -> that one face's file (a colour face: its metrics only)
//   velm_font_add(bytes, drawn)-> loaded; the board lays its words out again on the next frame
//   velm_font_failed(chars, bold) / velm_font_release(id)
//                              -> a request given up on: asked or claimed again later
//
// At most two requests are out at once: a face can be several megabytes (Japanese, 7 MB), and
// a board opening must not queue the whole machine's fonts ahead of its own snapshot. A face is
// cached by the browser for good (`Cache-Control: immutable`; its id changes with its file), so
// a second tab or a reload costs no transfer. Nothing is fetched while the tab is hidden.
//
// Mounted for every board, read-only ones too: drawing words is not an edit. On a server with
// no fonts route (404) or no right to it (401/403), the loop stops at the first answer.

/** Requests out at once, at most. */
export const MAX_OUT = 2;
/** How often the board is asked what its words lack. The answer is a queue's contents: cheap. */
export const TICK_MS = 250;
/** How many times a request that failed for a passing reason is tried, in all. */
export const MAX_TRIES = 3;
/** The wait before trying again, doubled each time. */
export const RETRY_MS = 2000;

const FACE_ID = /^[0-9a-f]{16}$/;

function root(apiBase) {
  return String(apiBase || '').replace(/\/+$/, '');
}

/** The list route for some characters in one weight. `apiBase` is the API root, `''` for this origin. */
export function listUrl(apiBase, chars, bold) {
  return `${root(apiBase)}/api/v1/fonts?chars=${encodeURIComponent(chars)}&bold=${bold ? 1 : 0}`;
}

/** One face's file. */
export function faceUrl(apiBase, id) {
  return `${root(apiBase)}/api/v1/fonts/${id}`;
}

/** `velm_font_wants`'s answer, checked: `[{chars, bold}]` with some characters in each. */
export function readWants(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw || '[]'));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((want) => want && typeof want.chars === 'string' && want.chars.length > 0)
    .map((want) => ({ chars: want.chars, bold: want.bold === true }));
}

/**
 * The list route's body, checked: the faces with an id the face route will take (sixteen
 * lowercase hex digits) and a `drawn` flag, which `velm_font_add` must be given as it came.
 */
export function readFaces(body) {
  const faces = body && typeof body === 'object' && Array.isArray(body.faces) ? body.faces : [];
  return faces
    .filter((face) => face && typeof face.id === 'string' && FACE_ID.test(face.id))
    .map((face) => ({
      id: face.id,
      family: typeof face.family === 'string' ? face.family : '',
      drawn: face.drawn === true,
      bytes: Number.isFinite(face.bytes) ? face.bytes : 0,
    }));
}

/**
 * Starts the loop. Returns `{ stop, tick, state }`, or `null` when this build of the board has
 * no font exports or the window cannot fetch.
 *
 * Options: `apiBase` (the API root, `''` for this origin), `token` (a standalone page's sign-in,
 * sent as `Authorization: Bearer`; `null` in a host, where `embed.js` authorises every request
 * under the API base), and `win`, the window (`fetch`, timers, `document.hidden`), for a test.
 */
export function mountFonts(mod, { apiBase = '', token = null, win = globalThis } = {}) {
  const verbs = ['velm_font_wants', 'velm_font_claim', 'velm_font_add', 'velm_font_failed', 'velm_font_release'];
  if (!mod || verbs.some((verb) => typeof mod[verb] !== 'function')) return null;
  if (!win || typeof win.fetch !== 'function') return null;

  const state = {
    live: true,
    /** No route, or no right to it: nothing more is asked this session. */
    off: false,
    out: 0,
    /** Requests waiting for room: `{kind: 'list', want, tries}` or `{kind: 'face', face, want, tries}`. */
    queue: [],
    /** List requests sent, and the faces loaded with the bytes they came to: for a test harness. */
    asked: 0,
    loaded: [],
    timer: 0,
  };
  const headers = token ? { Authorization: `Bearer ${token}` } : {};

  const stop = () => {
    state.live = false;
    win.clearTimeout(state.timer);
  };

  /** Every export guarded: once the module has thrown (`panic = "abort"`), it throws for ever. */
  const call = (verb, ...args) => {
    try {
      return mod[verb](...args);
    } catch {
      stop();
      return undefined;
    }
  };

  /** A request that failed for a passing reason: tried again later, a few times, then let go. */
  const later = (job, giveUp) => {
    if (job.tries >= MAX_TRIES) {
      giveUp();
      return;
    }
    win.setTimeout(() => {
      if (!state.live) return;
      state.queue.push(job);
      pump();
    }, RETRY_MS * 2 ** (job.tries - 1));
  };

  /** 401 and 403 are a server that will not serve this tab; 404 one with no fonts route. */
  const refused = (status) => status === 401 || status === 403;

  const list = async (job) => {
    const { want } = job;
    let response;
    state.asked += 1;
    try {
      response = await win.fetch(listUrl(apiBase, want.chars, want.bold), { headers, cache: 'no-store' });
    } catch {
      later(job, () => call('velm_font_failed', want.chars, want.bold));
      return;
    }
    if (response.status === 404 || refused(response.status)) {
      state.off = true;
      return;
    }
    if (!response.ok) {
      later(job, () => call('velm_font_failed', want.chars, want.bold));
      return;
    }
    let faces;
    try {
      faces = readFaces(await response.json());
    } catch {
      later(job, () => call('velm_font_failed', want.chars, want.bold));
      return;
    }
    // An empty list is an answer: the machine has no face for these characters (an emoji newer
    // than the system). They stay asked, so they are not asked about every frame.
    for (const face of faces) {
      if (call('velm_font_claim', face.id) === true) state.queue.push({ kind: 'face', face, want, tries: 0 });
    }
  };

  const fetchFace = async (job) => {
    const { face, want } = job;
    // Let go of the face, and of the characters that led to it, so a later look at the board
    // asks for them again rather than drawing boxes for the rest of the session.
    const giveUp = () => {
      call('velm_font_release', face.id);
      call('velm_font_failed', want.chars, want.bold);
    };
    let response;
    try {
      response = await win.fetch(faceUrl(apiBase, face.id), { headers });
    } catch {
      later(job, giveUp);
      return;
    }
    if (refused(response.status)) {
      state.off = true;
      giveUp();
      return;
    }
    if (!response.ok) {
      // 404: the file changed under velmd since it was listed. Asking for the characters again
      // lists the face under its new id.
      if (response.status === 404) giveUp();
      else later(job, giveUp);
      return;
    }
    let bytes;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch {
      later(job, giveUp);
      return;
    }
    if (call('velm_font_add', bytes, face.drawn) === true) {
      state.loaded.push({ id: face.id, family: face.family, drawn: face.drawn, bytes: bytes.length });
    } else {
      // Not a face the engine could read. Not tried again: the same bytes would fail the same way.
      call('velm_font_release', face.id);
    }
  };

  const hidden = () => Boolean(win.document && win.document.hidden);

  const pump = () => {
    // Paused, not dropped, behind another tab: the queue waits for the next tick it is seen.
    while (state.live && !state.off && !hidden() && state.out < MAX_OUT && state.queue.length > 0) {
      const job = state.queue.shift();
      job.tries += 1;
      state.out += 1;
      // Looked up at the call, not at mount: `embed.js` replaces `window.fetch` to authorise the
      // API, and a reference taken before that would go out without the token.
      Promise.resolve()
        .then(() => (job.kind === 'list' ? list(job) : fetchFace(job)))
        .catch(() => {})
        .finally(() => {
          state.out -= 1;
          pump();
        });
    }
  };

  const tick = () => {
    if (!state.live) return;
    if (!state.off && !hidden()) {
      const raw = call('velm_font_wants');
      if (!state.live) return;
      for (const want of readWants(raw)) state.queue.push({ kind: 'list', want, tries: 0 });
      pump();
    }
    state.timer = win.setTimeout(tick, TICK_MS);
  };

  state.timer = win.setTimeout(tick, 0);
  return { stop, tick, state };
}
