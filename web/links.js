// Link cards filling themselves in, in the browser.
//
// The desktop pastes a lone address as a card named by its host, then fetches the page and folds
// its title, blurb, picture and site icon over the card a moment later. It also fills in any card
// on screen that still lacks a name, an icon, or a picture its mode draws (`vellum-app`'s
// `actions.rs`, `poll_visible_link_previews` and `apply_link_fetches`). A tab cannot fetch
// somebody else's page (CORS), so velmd does, in sidecar mode:
// `GET /api/v1/link-preview?url=…[&image=1]` answers `{url, title, description, provider,
// thumbnail, favicon}`, the last two as blob hashes. This module is the loop between the board
// and that route:
//
//   velm_link_wants()     -> the cards on screen that lack something: [{doc, url, image}]
//   velm_link_fill(json)  -> folds answers over their cards, one undo step a batch:
//                            "" | "busy" (an edit holds the board: offer it again) | the reason
//
// Both are `crates/vellum-web/src/caret/panel.rs`, and the rules they apply are
// `caret/links.rs`'s. What is here is native's request side: three new requests a tick, at most
// six out at once, and native's dedup key (`Fetcher::request`), so a card is asked for once a
// session, or once more when its mode starts drawing a picture.
//
// Mount it for a board this tab can write to: a fill is a write. On a page with no preview route
// (a standalone velmd answers 404) or no right to it (401/403), the loop stops at the first answer
// and asks nothing again.

/** New requests a tick: native's `PER_FRAME`, so panning trickles requests out. */
export const PER_TICK = 3;
/** Requests out at once, at most: native's fetch pool, which is a few threads. */
export const MAX_OUT = 6;
/** How often the board is asked what it lacks. */
export const TICK_MS = 600;

/** The preview route for one address. `apiBase` is the API root, `''` for this page's origin. */
export function previewUrl(apiBase, url, image) {
  const root = String(apiBase || '').replace(/\/+$/, '');
  return `${root}/api/v1/link-preview?url=${encodeURIComponent(url)}${image ? '&image=1' : ''}`;
}

/**
 * Native's dedup key: the card, whether its picture is wanted, and the address.
 *
 * The picture flag is in it for native's reason. A card first asked for as a one-line row wants
 * only words. When it is switched to Large it must be asked again with the picture, and a key
 * without the flag would refuse that second request for the rest of the session.
 */
export function seenKey(want) {
  return `${want.doc}\u0001${want.image ? 1 : 0}\u0001${want.url}`;
}

/** `velm_link_wants`'s answer, checked: a list of `{doc, url, image}` for web pages only. */
export function readWants(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw || '[]'));
  } catch (error) {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((want) => want && typeof want.doc === 'string' && want.doc
      && typeof want.url === 'string' && /^https?:\/\//i.test(want.url))
    .map((want) => ({ doc: want.doc, url: want.url, image: want.image === true }));
}

/**
 * The route's body as `velm_link_fill` takes it: words or `null`, and the card it was for.
 *
 * The address is the card's, not the body's: the route may hand back a normalised address
 * (a trailing slash), and the fill drops an answer whose address the card does not hold.
 */
export function answerFor(want, body) {
  const fields = body && typeof body === 'object' ? body : {};
  const text = (value) => (typeof value === 'string' && value.trim() ? value : null);
  return {
    doc: want.doc,
    url: want.url,
    title: text(fields.title),
    description: text(fields.description),
    provider: text(fields.provider),
    thumbnail: text(fields.thumbnail),
    favicon: text(fields.favicon),
  };
}

/**
 * Starts the loop. Returns `{ stop, tick, state }`, or `null` when the module cannot fill cards.
 *
 * Options: `apiBase` (the API root, `''` for this origin), `token` (a standalone page's sign-in,
 * sent as `Authorization: Bearer`; `null` in a host, where `embed.js` authorises every request
 * under the API base), and `win`, the window (`fetch`, timers, `document`), for a test.
 */
export function mountLinkPreviews(mod, { apiBase = '', token = null, win = globalThis } = {}) {
  if (!mod || typeof mod.velm_link_wants !== 'function' || typeof mod.velm_link_fill !== 'function') {
    return null;
  }
  if (!win || typeof win.fetch !== 'function') return null;

  const state = {
    live: true,
    /// No route, or no right to it: nothing more is asked this session.
    off: false,
    seen: new Set(),
    /// Answers waiting for a moment the board is free to take them.
    ready: [],
    out: 0,
    /// Cards un-asked once after a refused fill; a second refusal leaves them asked.
    retried: new Set(),
    timer: 0,
  };
  const headers = token ? { Authorization: `Bearer ${token}` } : {};

  const stop = () => {
    state.live = false;
    win.clearTimeout(state.timer);
  };

  /** Hands what has come back to the board, unless an edit is holding it. */
  const flush = () => {
    if (!state.live || state.ready.length === 0) return;
    let answer;
    try {
      answer = String(mod.velm_link_fill(JSON.stringify(state.ready)) ?? '');
    } catch (error) {
      // `panic = "abort"`: a module that threw once throws for ever. Nothing more to do here.
      stop();
      return;
    }
    // Kept, and offered again on the next tick: native waits for a gesture rather than ending it.
    if (answer === 'busy') return;
    if (answer) {
      // Not applied, so the cards would otherwise stay blank for the session. Native un-asks
      // them (`forget_item`). Here that happens once per card, so a fill that keeps failing
      // cannot become a request a tick.
      for (const fetched of state.ready) {
        if (state.retried.has(fetched.doc)) continue;
        state.retried.add(fetched.doc);
        for (const key of [...state.seen]) {
          if (key.startsWith(`${fetched.doc}\u0001`)) state.seen.delete(key);
        }
      }
    }
    state.ready = [];
  };

  const ask = (want) => {
    state.seen.add(seenKey(want));
    state.out += 1;
    // Looked up at the call, not at mount: `embed.js` replaces `window.fetch` to authorise the
    // API, and a reference taken before that would go out without the token.
    Promise.resolve()
      .then(() => win.fetch(previewUrl(apiBase, want.url, want.image), { headers, cache: 'no-store' }))
      .then(async (response) => {
        if (response.status === 404 || response.status === 401 || response.status === 403) {
          state.off = true;
          return;
        }
        // Any other failure leaves the card asked: the route already answers a page it cannot
        // fetch with an offline card, so this is a server in trouble, not a page worth retrying.
        if (!response.ok) return;
        const body = await response.json();
        state.ready.push(answerFor(want, body));
        flush();
      })
      .catch(() => {})
      .finally(() => {
        state.out -= 1;
      });
  };

  const tick = () => {
    if (!state.live) return;
    flush();
    const hidden = Boolean(win.document && win.document.hidden);
    if (!state.off && !hidden) {
      let wants = [];
      try {
        wants = readWants(mod.velm_link_wants());
      } catch (error) {
        stop();
        return;
      }
      let room = Math.min(PER_TICK, MAX_OUT - state.out);
      for (const want of wants) {
        if (room <= 0) break;
        if (state.seen.has(seenKey(want))) continue;
        ask(want);
        room -= 1;
      }
    }
    state.timer = win.setTimeout(tick, TICK_MS);
  };

  state.timer = win.setTimeout(tick, 0);
  return { stop, tick, state };
}
