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
//
// An export waits for it (QA-12). The screen heals a block drawn before its face arrived on the
// next frame; a file is written once. So `export.js` asks the board for every face the file's
// words need (`velm_export_glyphs`), then `settle()` here: the loop's own work, done now and
// watched until nothing is queued, out or waiting to be tried again — or the time limit, or a
// stop. It says how it ended, failures by name, so a file that still has boxes says why.

/** Requests out at once, at most. */
export const MAX_OUT = 2;
/** How often the board is asked what its words lack. The answer is a queue's contents: cheap. */
export const TICK_MS = 250;
/** How many times a request that failed for a passing reason is tried, in all. */
export const MAX_TRIES = 3;
/** The wait before trying again, doubled each time. */
export const RETRY_MS = 2000;
/** How long an export waits for its faces, at most. A face is a few MB from this machine. */
export const SETTLE_MS = 30000;
/** How often a waiting export looks at the loop. */
export const SETTLE_POLL_MS = 50;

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
 * Starts the loop. Returns `{ stop, tick, settle, state }`, or `null` when this build of the board
 * has no font exports or the window cannot fetch.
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
    /** Why the loop is off: `'missing'` (no route) or `'refused'` (no right to it). */
    offWhy: '',
    /** Requests failed for a passing reason, waiting to be tried again. */
    waiting: 0,
    /**
     * Requests given up on, in order: `{chars, bold, why}`, `why` one of `'unreachable'` (no
     * answer, or an error, every try), `'changed'` (the face's file changed since it was listed:
     * asking again lists it anew) or `'unreadable'` (not a face the engine could read).
     */
    failures: [],
    /** Characters the machine has no face for, as the list route answered. */
    unmatched: [],
    /** Exports waiting (`settle`): while one is, a hidden tab still fetches. */
    urgent: 0,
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

  /** Records a request given up on, for an export waiting on it (`settle`). */
  const failed = (want, why) => {
    state.failures.push({ chars: want.chars, bold: want.bold, why });
  };

  /** A request that failed for a passing reason: tried again later, a few times, then let go. */
  const later = (job, giveUp) => {
    if (job.tries >= MAX_TRIES) {
      giveUp();
      failed(job.want, 'unreachable');
      return;
    }
    state.waiting += 1;
    win.setTimeout(() => {
      state.waiting -= 1;
      if (!state.live) return;
      state.queue.push(job);
      pump();
    }, RETRY_MS * 2 ** (job.tries - 1));
  };

  /** 401 and 403 are a server that will not serve this tab; 404 one with no fonts route. */
  const refused = (status) => status === 401 || status === 403;
  const turnOff = (status) => {
    state.off = true;
    state.offWhy = refused(status) ? 'refused' : 'missing';
  };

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
      turnOff(response.status);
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
    if (faces.length === 0) state.unmatched.push({ chars: want.chars, bold: want.bold });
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
      turnOff(response.status);
      giveUp();
      return;
    }
    if (!response.ok) {
      // 404: the file changed under velmd since it was listed. Asking for the characters again
      // lists the face under its new id.
      if (response.status === 404) {
        giveUp();
        failed(want, 'changed');
      } else later(job, giveUp);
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
      failed(want, 'unreadable');
    }
  };

  // An export waiting on the loop is the person's own request: it is not paused behind another tab.
  const hidden = () => state.urgent === 0 && Boolean(win.document && win.document.hidden);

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

  /** The loop's own work, at once: what the board wants now, queued and sent. */
  const pull = () => {
    const raw = call('velm_font_wants');
    if (!state.live) return;
    for (const want of readWants(raw)) state.queue.push({ kind: 'list', want, tries: 0 });
    pump();
  };

  const busy = () => state.queue.length + state.out + state.waiting;

  /**
   * Waits for every face the board has been asked for to have come, or failed (QA-12). Called by
   * an export after `velm_export_glyphs` asked: what that asked is pulled at once, and the loop
   * watched every `SETTLE_POLL_MS` until nothing is queued, out or waiting to be tried again.
   *
   * Resolves, never rejects but for a cancel (`signal`, an `AbortError`), with how it ended:
   *
   *   {ok: true,  reason: null,      loaded, failures: [], unmatched}   everything asked came
   *   {ok: false, reason: 'failed',  loaded, failures, unmatched}       some given up on
   *   {ok: false, reason: 'timeout', loaded, failures, unmatched, pending}
   *   {ok: false, reason: 'off',     off: 'missing' | 'refused', ...}  no route, or no right to it
   *   {ok: false, reason: 'stopped', ...}                              the board stopped answering
   *
   * `loaded` counts faces added while it waited; `failures` and `unmatched` are those of this
   * wait only (`state.failures`, `state.unmatched`). `onProgress({loaded, pending})` is told at
   * each look.
   */
  const settle = ({ timeout = SETTLE_MS, signal = null, onProgress = null } = {}) =>
    new Promise((resolve, reject) => {
      const from = { failures: state.failures.length, unmatched: state.unmatched.length, loaded: state.loaded.length };
      let done = false;
      let poll = 0;
      let limit = 0;
      const outcome = (extra) => ({
        loaded: state.loaded.length - from.loaded,
        failures: state.failures.slice(from.failures),
        unmatched: state.unmatched.slice(from.unmatched),
        ...extra,
      });
      const onAbort = () => finish(null);
      function finish(answer) {
        if (done) return;
        done = true;
        state.urgent -= 1;
        win.clearTimeout(poll);
        win.clearTimeout(limit);
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
        if (answer) resolve(answer);
        else {
          const error = new Error('Cancelled.');
          error.name = 'AbortError';
          reject(error);
        }
      }
      state.urgent += 1;
      if (signal && signal.aborted) {
        finish(null);
        return;
      }
      if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
      limit = win.setTimeout(() => finish(outcome({ ok: false, reason: 'timeout', pending: busy() })), timeout);
      const look = () => {
        if (done) return;
        if (state.live && !state.off) pull();
        if (!state.live) {
          finish(outcome({ ok: false, reason: 'stopped' }));
          return;
        }
        if (state.off) {
          finish(outcome({ ok: false, reason: 'off', off: state.offWhy || 'missing' }));
          return;
        }
        const pending = busy();
        if (pending === 0) {
          const answer = outcome({});
          const ok = answer.failures.length === 0;
          finish({ ...answer, ok, reason: ok ? null : 'failed' });
          return;
        }
        if (typeof onProgress === 'function') {
          try {
            onProgress({ loaded: state.loaded.length - from.loaded, pending });
          } catch {
            /* a progress bar's trouble is not the wait's */
          }
        }
        poll = win.setTimeout(look, SETTLE_POLL_MS);
      };
      look();
    });

  state.timer = win.setTimeout(tick, 0);
  return { stop, tick, settle, state };
}
