// *Set start view here* and *Go to start view* — the desktop's View menu pair, and the camera
// a board opens at.
//
// Stored where the desktop stores it (`vellum-app` `library.rs` `start_views`): beside the
// boards in `library.json`, not in the board. It is how this person looks at the board, and a
// camera in the CRDT would make every pan a candidate transaction — the desktop's own reason.
// velmd's `GET`/`POST /api/v1/boards/{id}/start-view` (VB2's `prefs.rs`) keep it in the
// desktop's shape, `[x, y, zoom]` with the zoom in **device pixels per world unit**, the unit
// `Camera::zoom` holds in both clients — what `camera_report`'s first field reads here.
//
// The desktop opens a board at its start view, and *Go to start view* on a board without one
// fits the board ("a board with no start view opens fitted, which is what 'go to the start'
// means for it"). Both are kept. A board opened on a search hit (`&item=`) or with a camera in
// its address (`&zoom=`) goes where it was asked instead.

import { authHeaders, resolveApiBase } from './export.js';

/** `"<zoom> <cx> <cy> …"` (`camera_report` / `velm_camera_now`) as `[x, y, zoom]`, or `null`. */
export function cameraFromReport(report) {
  const fields = String(report || '').trim().split(/\s+/).map(Number);
  if (fields.length < 3) return null;
  const [zoom, x, y] = fields;
  if (![zoom, x, y].every(Number.isFinite) || zoom <= 0) return null;
  return [x, y, zoom];
}

/** A server answer's camera, checked: `[x, y, zoom]` with a positive zoom, or `null`. */
export function readCamera(body) {
  const camera = body && typeof body === 'object' ? body.camera : null;
  if (!Array.isArray(camera) || camera.length !== 3) return null;
  if (!camera.every((value) => typeof value === 'number' && Number.isFinite(value))) return null;
  return camera[2] > 0 ? camera.slice() : null;
}

/** Whether a board opened with this address should be left where the address put it. */
export function addressChoosesCamera(search) {
  const params = new URLSearchParams(search || '');
  return params.has('item') || params.has('zoom');
}

/**
 * Ask `fn` until it stops answering `"busy"`, a frame at a time, for at most `limit` ms. The
 * viewer is borrowed for the length of a frame, and the exports here answer `"busy"` then.
 */
export async function untilFree(win, fn, limit = 2000) {
  const began = Date.now();
  for (;;) {
    const answer = fn();
    if (answer !== 'busy' || Date.now() - began > limit) return answer;
    await new Promise((resolve) => win.setTimeout(resolve, 16));
  }
}

/**
 * The start view for one board: `get()`, `set(camera)`, `go(mod)`, `here(mod)`.
 * `boardId` is the board's id on the server; with none (a static board) every call answers
 * a sentence saying there is nothing to keep it against, as the desktop does for an unsaved
 * board.
 */
export function createStartView({ boardId, apiBase = '', blobBase = '', token = null, win = globalThis } = {}) {
  const base = resolveApiBase({ apiBase, blobBase }, win.location ? win.location.href : 'http://localhost/');
  const url = base && boardId
    ? new URL(`api/v1/boards/${encodeURIComponent(boardId)}/start-view`, base).href
    : null;
  const unsaved = 'Save the board first, so there is something to remember the view against';

  const request = async (init = {}) => {
    let response;
    try {
      response = await win.fetch(url, { cache: 'no-store', ...init, headers: authHeaders(token, init.headers || {}) });
    } catch {
      throw new Error('The server could not be reached.');
    }
    if (!response.ok) {
      if (response.status === 404 || response.status === 405) {
        throw new Error('This server cannot keep a start view. Update velmd.');
      }
      if (response.status === 403) throw new Error('This server does not let this page set a start view.');
      throw new Error(`The server refused that (${response.status}).`);
    }
    return readCamera(await response.json().catch(() => null));
  };

  return {
    /** Whether this board has somewhere to keep a start view. */
    get available() { return Boolean(url); },
    /** The stored camera, or `null`. */
    async get() {
      if (!url) return null;
      return request();
    },
    /** Store `camera` (`[x, y, zoom]`), or clear it with `null`. Answers what was stored. */
    async set(camera) {
      if (!url) throw new Error(unsaved);
      return request({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ camera }),
      });
    },
    /** *Set start view here*: the camera now, stored. Answers the sentence to show. */
    async here(mod) {
      if (!url) throw new Error(unsaved);
      const report = await untilFree(win, () => (typeof mod.velm_camera_now === 'function' ? mod.velm_camera_now() : mod.camera_report()));
      const camera = cameraFromReport(report);
      if (!camera) throw new Error('The board is not on screen yet.');
      await this.set(camera);
      return 'Start view set';
    },
    /**
     * *Go to start view*: the stored camera, or the whole board fitted when there is none.
     * Answers `'start'`, `'fit'` or throws a sentence.
     */
    async go(mod) {
      const camera = url ? await this.get() : null;
      if (camera && typeof mod.velm_camera_set === 'function') {
        const answer = await untilFree(win, () => mod.velm_camera_set(camera[0], camera[1], camera[2]));
        if (answer === 'ok') return 'start';
      }
      if (typeof mod.fit_board === 'function') mod.fit_board();
      return 'fit';
    },
  };
}
