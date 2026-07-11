// Theme resolver for the popup and practice pages (plain script, loaded first).
// Reads the `theme` setting ('system'|'light'|'dark'), resolves 'system' against the
// OS, and stamps html[data-theme-resolved] which the dark CSS layer keys on.
// A localStorage cache is applied synchronously to avoid a flash on repeat visits.
(function () {
  const KEY = 'vm-theme-resolved';
  const root = document.documentElement;

  // 1) synchronous best-guess from the last resolution → no FOUC on repeat visits
  try {
    const cached = localStorage.getItem(KEY);
    if (cached === 'dark' || cached === 'light') root.dataset.themeResolved = cached;
  } catch {}

  const mql = window.matchMedia('(prefers-color-scheme: dark)');
  let pref = 'system';

  function resolve() {
    const r = pref === 'system' ? (mql.matches ? 'dark' : 'light') : pref;
    root.dataset.themeResolved = r;
    try { localStorage.setItem(KEY, r); } catch {}
  }

  // 2) reconcile with the stored setting (async) + live-update on change
  try {
    chrome.storage.sync.get({ theme: 'system' }, (v) => { pref = v.theme || 'system'; resolve(); });
    chrome.storage.onChanged.addListener((c, ns) => {
      if (ns === 'sync' && c.theme) { pref = c.theme.newValue || 'system'; resolve(); }
    });
  } catch {
    resolve();
  }

  // 3) follow OS appearance changes while in 'system'
  mql.addEventListener('change', () => { if (pref === 'system') resolve(); });
})();
