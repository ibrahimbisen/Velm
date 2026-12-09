// The theme, before the first paint — a classic script in <head>, deliberately not a module.
//
// A module runs after the document is parsed, and a browser may paint before that: a dark host
// would flash a light page (and a light canvas) on every load. So this runs first, synchronously,
// and decides `data-velm-theme` from what is known that early:
//
//   1. inside a host (`embed=1`, framed): the theme the host last sent, which `embed.js` keeps in
//      sessionStorage as `velm.theme` (not a secret — one of two words);
//   2. otherwise `?theme=light|dark`;
//   3. otherwise the operating system's preference.
//
// `embed.js` applies the authoritative value as soon as the host answers; this is only the guess
// that makes the first frame right in the common case.
//
// It also narrows the Content-Security-Policy for a page inside a host. The pages carry a
// policy that has to allow a standalone page to reach any server the person types in; inside a
// host the API is always on the loopback interface, so a second, stricter policy is added —
// browsers enforce every policy present, so the stricter one wins. It is added here, before any
// other script runs, because a policy only governs what is fetched after it exists.
(function () {
  var root = document.documentElement;
  var theme = null;
  var embedded = false;
  try {
    var params = new URLSearchParams(window.location.search);
    embedded = params.get('embed') === '1' && window.parent !== window;
    if (embedded) {
      try {
        theme = window.sessionStorage.getItem('velm.theme');
      } catch (e) {
        theme = null;
      }
    }
    if (theme !== 'light' && theme !== 'dark') {
      var asked = params.get('theme');
      theme = asked === 'light' || asked === 'dark' ? asked : null;
    }
  } catch (e) {
    theme = null;
  }
  if (theme !== 'light' && theme !== 'dark') {
    try {
      theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (e) {
      theme = 'light';
    }
  }
  root.setAttribute('data-velm-theme', theme);
  root.style.colorScheme = theme;

  if (embedded && document.head) {
    var policy = document.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    // No `[::1]`: a CSP host source cannot name an IPv6 literal (Chrome logs it as invalid and
    // ignores it), and the sidecar binds 127.0.0.1 only.
    policy.content =
      "connect-src 'self' blob: data: http://127.0.0.1:* http://localhost:*; " +
      "img-src 'self' data: blob:";
    document.head.appendChild(policy);
  }
})();
