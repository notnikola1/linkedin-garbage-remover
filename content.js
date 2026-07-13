// LinkedIn Garbage Remover - content script
// Hides feed posts whose text contains any blocked word. Reacts instantly to
// word-list changes made in the popup (chrome.storage.onChanged).

(() => {
  const HIDDEN_ATTR = "data-liwb-hidden"; // set on hidden post roots, value = matched word
  const PREV_DISPLAY_ATTR = "data-liwb-prev-display"; // original inline display value, restored on unhide

  let blockedWords = [];
  let rescanScheduled = false;

  const normalize = (list) =>
    [
      ...new Set(
        (list || [])
          .map((w) => String(w).trim().toLowerCase())
          .filter(Boolean)
      ),
    ];

  // LinkedIn's feed DOM has changed over time; cover both variants.
  // New (2025+) feed: obfuscated class names, posts are div[role="listitem"]
  // inside <main>, wrapped by a div[data-lazy-mount-id] mount node.
  // Classic feed: .feed-shared-update-v2 / div[data-id^="urn:li:activity"].
  const CANDIDATE_SELECTOR = [
    'main div[role="listitem"]',
    "div.feed-shared-update-v2",
    'div[data-id^="urn:li:activity"]',
  ].join(",");

  // Hide the outermost wrapper of the post so no empty shell remains.
  function postRootOf(el) {
    return el.closest("div[data-lazy-mount-id]") || el;
  }

  function findMatch(text) {
    for (const word of blockedWords) {
      if (text.includes(word)) return word;
    }
    return null;
  }

  function hide(root, word) {
    if (!root.hasAttribute(PREV_DISPLAY_ATTR)) {
      // e.g. the lazy-mount wrapper carries inline "display: contents" - keep it for restore
      root.setAttribute(PREV_DISPLAY_ATTR, root.style.display || "");
    }
    root.setAttribute(HIDDEN_ATTR, word);
    root.style.setProperty("display", "none", "important");
  }

  function unhide(root) {
    const prev = root.getAttribute(PREV_DISPLAY_ATTR) || "";
    if (prev) {
      root.style.display = prev;
    } else {
      root.style.removeProperty("display");
    }
    root.removeAttribute(HIDDEN_ATTR);
    root.removeAttribute(PREV_DISPLAY_ATTR);
  }

  function applyFilter() {
    // Re-check posts we previously hid, so removing a word un-hides them instantly.
    for (const root of document.querySelectorAll(`[${HIDDEN_ATTR}]`)) {
      const text = (root.textContent || "").toLowerCase();
      const match = findMatch(text);
      if (match) {
        root.setAttribute(HIDDEN_ATTR, match);
      } else {
        unhide(root);
      }
    }

    if (blockedWords.length === 0) return;

    for (const el of document.querySelectorAll(CANDIDATE_SELECTOR)) {
      const root = postRootOf(el);
      if (root.hasAttribute(HIDDEN_ATTR)) continue;
      const text = (root.textContent || "").toLowerCase();
      const match = findMatch(text);
      if (match) hide(root, match);
    }
  }

  function scheduleApply() {
    if (rescanScheduled) return;
    rescanScheduled = true;
    setTimeout(() => {
      rescanScheduled = false;
      applyFilter();
    }, 150);
  }

  // Initial load of the word list.
  chrome.storage.sync.get({ blockedWords: [] }, (data) => {
    blockedWords = normalize(data.blockedWords);
    applyFilter();
  });

  // Instant re-apply when the list changes in the popup.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && changes.blockedWords) {
      blockedWords = normalize(changes.blockedWords.newValue);
      applyFilter();
    }
  });

  // LinkedIn is a SPA with an infinite-scroll feed - watch for new posts.
  const observer = new MutationObserver(scheduleApply);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
})();
