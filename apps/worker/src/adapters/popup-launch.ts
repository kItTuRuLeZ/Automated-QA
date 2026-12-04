/**
 * Many HTML courses start from a launch page whose "Launch Course" button opens the real course in a
 * pop-up window (window.open('shell.html')). The scanner follows one page, so it would stay on the
 * launcher. This init script makes window.open of a same-site course page load that page in the same
 * window instead. Documents (PDF, Office files), media, other sites, and windows opened with _self,
 * _parent or _top are left alone, so resource links still behave as they do for a learner, and so is
 * anything opened from inside a Storyline or Rise player, where the course is already open.
 *
 * Only the launch itself is redirected: from the first launch page in a browser tab, and only to a page whose name looks like a course entry
 * (index, story, shell, launch, course, player, start, main or default). A course's own glossary, help or resources
 * pop-up keeps opening as a pop-up, so it never replaces the course in the middle of a walk.
 */
export function popupLaunchScript(): string {
  return `(() => {
  if (window.__cqaPopupLaunch) return;
  window.__cqaPopupLaunch = true;
  const original = window.open;
  const DOC = /\\.(pdf|docx?|xlsx?|pptx?|zip|mp4|mp3|m4a|wav|png|jpe?g|gif|svg|txt|csv)(?:[?#]|$)/i;
  const ENTRY = /(?:^|\\/)(?:[^/]*[_-])?(?:index|story|shell|launch|launcher|course|player|start|main|default)[^/]*\\.html?$|\\/$/i;
  const DONE = '__cqaPopupLaunched';
  window.open = function (url, target, features) {
    try {
      // Inside a Storyline or Rise player the course is already open: its own "open in new window" links stay pop-ups.
      if (typeof window.globalProvideData === 'function' || document.getElementById('__CONFIG__') || window.DS) return original.apply(this, arguments);
      const t = target === undefined || target === null ? '' : String(target);
      if (url && !/^_(self|parent|top)$/i.test(t)) {
        const dest = new URL(String(url), location.href);
        // The launcher is remembered, so going back to it (a replayed step) launches again, while pop-ups from inside the course do not.
        let launcher = null;
        try { launcher = sessionStorage.getItem(DONE); } catch (e) { /* storage blocked: treat as not launched */ }
        if ((launcher === null || launcher === location.href) && dest.origin === location.origin && (dest.protocol === 'http:' || dest.protocol === 'https:') && !DOC.test(dest.pathname) && ENTRY.test(dest.pathname)) {
          try { sessionStorage.setItem(DONE, location.href); } catch (e) { /* storage blocked */ }
          const top = window.top === window ? window : window.top;
          top.location.href = dest.href;
          return top;
        }
      }
    } catch (e) { /* cross-origin top or bad URL: fall back to the browser's own behaviour */ }
    return original.apply(this, arguments);
  };
})();`;
}
