// LinkedIn Garbage Remover - content script
// Hides feed posts and job listings whose text contains any blocked word.
// Reacts instantly to word-list changes made in the popup (chrome.storage.onChanged).

(() => {
  const normalize = (list) =>
    [
      ...new Set(
        (list || [])
          .map((w) => String(w).trim().toLowerCase())
          .filter(Boolean)
      ),
    ];

  function findMatch(list, text) {
    for (const word of list) {
      if (text.includes(word)) return word;
    }
    return null;
  }

  // Creates a hide/unhide pair bound to a given set of marker attributes,
  // so feed posts, job cards and the job details pane can each be tracked
  // independently without stepping on one another.
  //
  // scannedAttr marks a root that's been checked and did NOT match, so
  // routine mutation-triggered rescans can skip it instead of recomputing
  // textContent for the same (potentially huge, ever-growing) set of posts
  // on every single DOM tick. LinkedIn's feed/job list never unmount old
  // items as you scroll, so without this cache the per-tick cost grows
  // unbounded for the life of the tab - that's what was driving memory/CPU
  // through the roof on long sessions.
  function makeHider(hiddenAttr, prevDisplayAttr, scannedAttr) {
    return {
      hiddenAttr,
      scannedAttr,
      hide(root, word) {
        if (!root.hasAttribute(prevDisplayAttr)) {
          // e.g. a lazy-mount wrapper carries inline "display: contents" - keep it for restore
          root.setAttribute(prevDisplayAttr, root.style.display || "");
        }
        root.setAttribute(hiddenAttr, word);
        root.removeAttribute(scannedAttr);
        root.style.setProperty("display", "none", "important");
      },
      unhide(root) {
        const prev = root.getAttribute(prevDisplayAttr) || "";
        if (prev) {
          root.style.display = prev;
        } else {
          root.style.removeProperty("display");
        }
        root.removeAttribute(hiddenAttr);
        root.removeAttribute(prevDisplayAttr);
      },
      markScanned(root) {
        root.setAttribute(scannedAttr, "");
      },
      clearAllScanned() {
        for (const el of document.querySelectorAll(`[${scannedAttr}]`)) {
          el.removeAttribute(scannedAttr);
        }
      },
    };
  }

  let blockedWords = [];
  let blockedCompanies = [];
  let blockedPositions = [];
  let blockedJobDescriptions = [];
  let blockedCountries = [];
  let highlightWords = [];
  let revealHidden = false;
  let rescanScheduled = false;
  let pendingMutations = [];

  // --- Keyword highlighting -------------------------------------------------
  // Instead of hiding, marks a container (outline) and wraps the actual
  // matched text inline (<mark>). Shares the makeHider() scanned-cache idea
  // via its own makeHighlighter() sibling, and shares the same
  // full/mutations apply pattern as the hide filters below.

  const HIGHLIGHT_MARK_CLASS = "liwb-highlight-mark";

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function unwrapMatches(root) {
    const marks = root.querySelectorAll(`mark.${HIGHLIGHT_MARK_CLASS}`);
    if (!marks.length) return;
    for (const mark of marks) {
      mark.replaceWith(document.createTextNode(mark.textContent));
    }
    root.normalize();
  }

  // Walks root's text nodes and wraps every occurrence of any highlight
  // word in a <mark>. Always unwraps first so re-deriving (word list
  // changed, or LinkedIn edited the post in place) never double-wraps.
  function wrapMatches(root, words) {
    unwrapMatches(root);
    if (words.length === 0) return;

    const regex = new RegExp(`(${words.map(escapeRegExp).join("|")})`, "gi");
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parentTag = node.parentElement ? node.parentElement.tagName : "";
        if (parentTag === "SCRIPT" || parentTag === "STYLE" || parentTag === "MARK") {
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const textNodes = [];
    let node;
    while ((node = walker.nextNode())) {
      regex.lastIndex = 0;
      if (regex.test(node.textContent)) textNodes.push(node);
    }

    for (const textNode of textNodes) {
      const text = textNode.textContent;
      const frag = document.createDocumentFragment();
      let lastIndex = 0;
      regex.lastIndex = 0;
      let match;
      while ((match = regex.exec(text))) {
        if (match.index > lastIndex) {
          frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
        }
        const mark = document.createElement("mark");
        mark.className = HIGHLIGHT_MARK_CLASS;
        mark.textContent = match[0];
        frag.appendChild(mark);
        lastIndex = match.index + match[0].length;
      }
      if (lastIndex < text.length) {
        frag.appendChild(document.createTextNode(text.slice(lastIndex)));
      }
      textNode.replaceWith(frag);
    }
  }

  function makeHighlighter(markedAttr, scannedAttr) {
    return {
      markedAttr,
      scannedAttr,
      mark(root, word, words) {
        root.setAttribute(markedAttr, word);
        root.removeAttribute(scannedAttr);
        wrapMatches(root, words);
      },
      unmark(root) {
        root.removeAttribute(markedAttr);
        unwrapMatches(root);
      },
      markScanned(root) {
        root.setAttribute(scannedAttr, "");
      },
      clearAllScanned() {
        for (const el of document.querySelectorAll(`[${scannedAttr}]`)) {
          el.removeAttribute(scannedAttr);
        }
      },
    };
  }

  // Washes the whole post/card in color via an absolutely-positioned overlay
  // rather than setting background-color directly on the root - LinkedIn's
  // actual white "card" background usually lives on a descendant, not the
  // root wrapper we mark, so a plain background-color would get hidden
  // underneath it. The overlay sits visually on top instead (pointer-events:
  // none keeps every click/hover on the real post working normally).
  //
  // The marked root itself is sometimes a feed "lazy-mount" wrapper LinkedIn
  // renders with inline style="display: contents" (see the hide() comment
  // above) - an element with display:contents generates no box at all, so a
  // ::after positioned against IT doesn't get sized to that element; it
  // falls back to a much larger ancestor and visually washes far more than
  // one post. position/outline are harmless no-ops on a display:contents
  // element (nothing to leak), but the ::after + position:absolute overlay
  // is only ever generated on selectors guaranteed to be a real rendered
  // box: the actual listitem/card element, never the bare marked root.
  function injectHighlightStyles() {
    const style = document.createElement("style");
    style.textContent = `
      [data-liwb-feed-highlighted],
      [data-liwb-feed-highlighted] div[role="listitem"],
      [data-liwb-job-card-highlighted],
      [data-liwb-job-detail-highlighted] {
        position: relative;
        outline: 2px solid rgba(217, 119, 6, 0.9);
        outline-offset: -2px;
        border-radius: 8px;
      }
      [data-liwb-feed-highlighted] div[role="listitem"]::after,
      [data-liwb-feed-highlighted].feed-shared-update-v2::after,
      [data-liwb-feed-highlighted][data-id^="urn:li:activity"]::after,
      [data-liwb-job-card-highlighted]::after,
      [data-liwb-job-detail-highlighted]::after {
        content: "";
        position: absolute;
        inset: 0;
        background: rgba(251, 191, 36, 0.22);
        border-radius: inherit;
        pointer-events: none;
        z-index: 1;
      }
      mark.${HIGHLIGHT_MARK_CLASS} {
        position: relative;
        z-index: 2;
        background: #fbbf24;
        color: #1d2226;
        border-radius: 2px;
        padding: 0 1px;
      }
    `;
    document.documentElement.appendChild(style);
  }

  // --- Feed post filter ---------------------------------------------------

  const feedHider = makeHider(
    "data-liwb-hidden",
    "data-liwb-prev-display",
    "data-liwb-scanned"
  );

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

  // Walk up from a mutated node to the feed post root it belongs to, if any.
  // Used to invalidate a single post's "already scanned, no match" marker
  // when LinkedIn edits its content in place (e.g. a translation swap or a
  // "see more" expansion), without re-deriving anything else.
  function feedRootFromMutationTarget(target) {
    const el = target.nodeType === 1 ? target : target.parentElement;
    if (!el) return null;
    const candidate = el.closest(CANDIDATE_SELECTOR);
    return candidate ? postRootOf(candidate) : null;
  }

  // A root is only actually hidden when it matches a blocked word, isn't
  // exempted by also matching a highlight word (highlighting always wins -
  // applyFeedHighlight has already run and resolved feedHighlighter.markedAttr
  // for this tick by the time this is called, see applyAllFilters), and the
  // "show hidden items" toggle isn't on.
  function shouldHide(match, highlighter, root) {
    return Boolean(match) && !revealHidden && !root.hasAttribute(highlighter.markedAttr);
  }

  function applyFeedFilter(full, mutations) {
    if (blockedWords.length === 0) {
      if (full) {
        for (const root of document.querySelectorAll(`[${feedHider.hiddenAttr}]`)) {
          feedHider.unhide(root);
        }
      }
      return;
    }

    if (full) {
      // Word list changed - fully re-derive: recheck everything currently
      // hidden (a removed word should instantly unhide it) and drop every
      // "no match" cache so the next pass re-examines the whole feed.
      for (const root of document.querySelectorAll(`[${feedHider.hiddenAttr}]`)) {
        const text = (root.textContent || "").toLowerCase();
        const match = findMatch(blockedWords, text);
        if (shouldHide(match, feedHighlighter, root)) {
          root.setAttribute(feedHider.hiddenAttr, match);
        } else {
          feedHider.unhide(root);
        }
      }
      feedHider.clearAllScanned();
    } else if (mutations) {
      // Routine tick: only invalidate posts LinkedIn actually touched, so
      // this stays cheap regardless of how many posts have piled up in the
      // feed over the session.
      for (const m of mutations) {
        const root = feedRootFromMutationTarget(m.target);
        if (root) root.removeAttribute(feedHider.scannedAttr);
      }
    }

    for (const el of document.querySelectorAll(CANDIDATE_SELECTOR)) {
      const root = postRootOf(el);
      if (
        root.hasAttribute(feedHider.hiddenAttr) ||
        root.hasAttribute(feedHider.scannedAttr)
      ) {
        continue;
      }
      const text = (root.textContent || "").toLowerCase();
      const match = findMatch(blockedWords, text);
      if (shouldHide(match, feedHighlighter, root)) {
        feedHider.hide(root, match);
      } else {
        feedHider.markScanned(root);
      }
    }
  }

  const feedHighlighter = makeHighlighter(
    "data-liwb-feed-highlighted",
    "data-liwb-feed-highlight-scanned"
  );

  function applyFeedHighlight(full, mutations) {
    if (highlightWords.length === 0) {
      if (full) {
        for (const root of document.querySelectorAll(`[${feedHighlighter.markedAttr}]`)) {
          feedHighlighter.unmark(root);
        }
      }
      return;
    }

    if (full) {
      for (const root of document.querySelectorAll(`[${feedHighlighter.markedAttr}]`)) {
        const text = (root.textContent || "").toLowerCase();
        const match = findMatch(highlightWords, text);
        if (match) {
          feedHighlighter.mark(root, match, highlightWords);
        } else {
          feedHighlighter.unmark(root);
        }
      }
      feedHighlighter.clearAllScanned();
    } else if (mutations) {
      for (const m of mutations) {
        const root = feedRootFromMutationTarget(m.target);
        if (root) root.removeAttribute(feedHighlighter.scannedAttr);
      }
    }

    for (const el of document.querySelectorAll(CANDIDATE_SELECTOR)) {
      const root = postRootOf(el);
      // Runs regardless of current hide state - the hide pass (which runs
      // after this one, see applyAllFilters) reads feedHighlighter.markedAttr
      // to exempt matches from being hidden, so this must resolve first.
      if (
        root.hasAttribute(feedHighlighter.markedAttr) ||
        root.hasAttribute(feedHighlighter.scannedAttr)
      ) {
        continue;
      }
      const text = (root.textContent || "").toLowerCase();
      const match = findMatch(highlightWords, text);
      if (match) {
        feedHighlighter.mark(root, match, highlightWords);
      } else {
        feedHighlighter.markScanned(root);
      }
    }
  }

  // --- Job search filter ---------------------------------------------------
  // Two surfaces on LinkedIn's job search pages:
  //  - the results list, made of individual job cards
  //  - the details pane for whichever job is currently open
  // Company/position words apply to both; description words only apply to
  // the details pane, since the results list doesn't show the job body.

  const jobCardHider = makeHider(
    "data-liwb-job-card-hidden",
    "data-liwb-job-card-prev-display",
    "data-liwb-job-card-scanned"
  );
  const jobDetailHider = makeHider(
    "data-liwb-job-detail-hidden",
    "data-liwb-job-detail-prev-display",
    "data-liwb-job-detail-scanned"
  );

  // "job-card-component-ref-*" is LinkedIn's own semantic component key for a
  // job card, which tends to survive CSS-hash churn better than class names.
  // data-occludable-job-id is an older/alternate marker on the list <li>.
  const JOB_CARD_SELECTOR = [
    '[componentkey^="job-card-component-ref-"]',
    "li[data-occludable-job-id]",
  ].join(",");

  const JOB_DETAILS_SELECTOR =
    '[data-sdui-screen="com.linkedin.sdui.flagshipnav.jobs.SemanticJobDetails"]';

  function jobCardRootOf(el) {
    return (
      el.closest("li[data-occludable-job-id]") ||
      el.closest("li") ||
      el.parentElement?.parentElement ||
      el
    );
  }

  function jobCardRootFromMutationTarget(target) {
    const el = target.nodeType === 1 ? target : target.parentElement;
    if (!el) return null;
    const candidate = el.closest(JOB_CARD_SELECTOR);
    return candidate ? jobCardRootOf(candidate) : null;
  }

  function extractJobCardInfo(root) {
    const dismissBtn = root.querySelector(
      'button[aria-label^="Dismiss "][aria-label$=" job"]'
    );
    const label = dismissBtn ? dismissBtn.getAttribute("aria-label") : "";
    let position = label ? label.slice("Dismiss ".length, -" job".length) : "";

    // Card layout is consistently three short lines: title, company,
    // location (e.g. "Belgrade, Serbia" / "Remote"). Title comes from the
    // dismiss button label when present, so paragraphs[0] is only a fallback
    // for it - company and location keep their fixed paragraph positions
    // either way.
    const paragraphs = [...root.querySelectorAll("p")]
      .map((p) => p.textContent.trim())
      .filter(Boolean);
    if (!position) position = paragraphs[0] || "";
    const company = paragraphs[1] || "";
    const location = paragraphs[2] || "";

    return {
      position: position.toLowerCase(),
      company: company.toLowerCase(),
      location: location.toLowerCase(),
    };
  }

  // Nearest ancestor of `a` that also contains `b` - used to scope location
  // extraction to just the top-card region instead of the whole pane.
  function commonAncestor(a, b) {
    let el = a;
    while (el && !el.contains(b)) el = el.parentElement;
    return el;
  }

  function extractJobDetailsInfo(pane) {
    const companyLink = pane.querySelector('a[href*="/company/"]');
    const titleLink = pane.querySelector('a[href*="/jobs/view/"]');
    const aboutSection = pane.querySelector('[id^="JobDetails_AboutTheJob_"]');
    // The details pane has no stable location selector (SDUI class names are
    // obfuscated/rotate), so location is approximated as the text of the
    // smallest container wrapping both the title and company links - that
    // top-card region holds title/company/location/posted-time and nothing
    // else, so a plain substring match against it is safe.
    const topCard =
      companyLink && titleLink ? commonAncestor(titleLink, companyLink) : null;

    return {
      company: (companyLink?.textContent || "").trim().toLowerCase(),
      position: (titleLink?.textContent || "").trim().toLowerCase(),
      description: (aboutSection?.textContent || "").trim().toLowerCase(),
      location: (topCard?.textContent || "").trim().toLowerCase(),
    };
  }

  function matchJobCard(root) {
    const { position, company, location } = extractJobCardInfo(root);
    return (
      findMatch(blockedPositions, position) ||
      findMatch(blockedCompanies, company) ||
      findMatch(blockedCountries, location)
    );
  }

  function applyJobCardFilter(full, mutations) {
    const hasFilters =
      blockedPositions.length > 0 ||
      blockedCompanies.length > 0 ||
      blockedCountries.length > 0;

    if (!hasFilters) {
      if (full) {
        for (const root of document.querySelectorAll(`[${jobCardHider.hiddenAttr}]`)) {
          jobCardHider.unhide(root);
        }
      }
      return;
    }

    if (full) {
      for (const root of document.querySelectorAll(`[${jobCardHider.hiddenAttr}]`)) {
        const match = matchJobCard(root);
        if (shouldHide(match, jobCardHighlighter, root)) {
          root.setAttribute(jobCardHider.hiddenAttr, match);
        } else {
          jobCardHider.unhide(root);
        }
      }
      jobCardHider.clearAllScanned();
    } else if (mutations) {
      for (const m of mutations) {
        const root = jobCardRootFromMutationTarget(m.target);
        if (root) root.removeAttribute(jobCardHider.scannedAttr);
      }
    }

    for (const el of document.querySelectorAll(JOB_CARD_SELECTOR)) {
      const root = jobCardRootOf(el);
      if (
        root.hasAttribute(jobCardHider.hiddenAttr) ||
        root.hasAttribute(jobCardHider.scannedAttr)
      ) {
        continue;
      }
      const match = matchJobCard(root);
      if (shouldHide(match, jobCardHighlighter, root)) {
        jobCardHider.hide(root, match);
      } else {
        jobCardHider.markScanned(root);
      }
    }
  }

  const jobCardHighlighter = makeHighlighter(
    "data-liwb-job-card-highlighted",
    "data-liwb-job-card-highlight-scanned"
  );
  const jobDetailHighlighter = makeHighlighter(
    "data-liwb-job-detail-highlighted",
    "data-liwb-job-detail-highlight-scanned"
  );

  function applyJobCardHighlight(full, mutations) {
    if (highlightWords.length === 0) {
      if (full) {
        for (const root of document.querySelectorAll(`[${jobCardHighlighter.markedAttr}]`)) {
          jobCardHighlighter.unmark(root);
        }
      }
      return;
    }

    if (full) {
      for (const root of document.querySelectorAll(`[${jobCardHighlighter.markedAttr}]`)) {
        const { position, company } = extractJobCardInfo(root);
        const match = findMatch(highlightWords, position) || findMatch(highlightWords, company);
        if (match) {
          jobCardHighlighter.mark(root, match, highlightWords);
        } else {
          jobCardHighlighter.unmark(root);
        }
      }
      jobCardHighlighter.clearAllScanned();
    } else if (mutations) {
      for (const m of mutations) {
        const root = jobCardRootFromMutationTarget(m.target);
        if (root) root.removeAttribute(jobCardHighlighter.scannedAttr);
      }
    }

    for (const el of document.querySelectorAll(JOB_CARD_SELECTOR)) {
      const root = jobCardRootOf(el);
      if (
        root.hasAttribute(jobCardHighlighter.markedAttr) ||
        root.hasAttribute(jobCardHighlighter.scannedAttr)
      ) {
        continue;
      }
      const { position, company } = extractJobCardInfo(root);
      const match = findMatch(highlightWords, position) || findMatch(highlightWords, company);
      if (match) {
        jobCardHighlighter.mark(root, match, highlightWords);
      } else {
        jobCardHighlighter.markScanned(root);
      }
    }
  }

  // Only one details pane exists at a time, so this is already O(1) per
  // tick - no scanned-cache needed here.
  function applyJobDetailFilter() {
    const pane = document.querySelector(JOB_DETAILS_SELECTOR);

    // Details pane got replaced/removed (e.g. navigated away) - drop stale markers.
    for (const hidden of document.querySelectorAll(`[${jobDetailHider.hiddenAttr}]`)) {
      if (hidden !== pane) jobDetailHider.unhide(hidden);
    }

    if (!pane) return;

    const { company, position, description, location } = extractJobDetailsInfo(pane);
    const match =
      findMatch(blockedPositions, position) ||
      findMatch(blockedCompanies, company) ||
      findMatch(blockedJobDescriptions, description) ||
      findMatch(blockedCountries, location);

    if (shouldHide(match, jobDetailHighlighter, pane)) {
      jobDetailHider.hide(pane, match);
    } else if (pane.hasAttribute(jobDetailHider.hiddenAttr)) {
      jobDetailHider.unhide(pane);
    }
  }

  // Same O(1)-per-tick reasoning as applyJobDetailFilter - one pane, no cache
  // needed. Runs regardless of current hide state - applyJobDetailFilter
  // (which runs after this one, see applyAllFilters) reads
  // jobDetailHighlighter.markedAttr to exempt matches from being hidden.
  function applyJobDetailHighlight() {
    const pane = document.querySelector(JOB_DETAILS_SELECTOR);

    for (const marked of document.querySelectorAll(`[${jobDetailHighlighter.markedAttr}]`)) {
      if (marked !== pane) jobDetailHighlighter.unmark(marked);
    }

    if (!pane || highlightWords.length === 0) {
      if (pane && pane.hasAttribute(jobDetailHighlighter.markedAttr)) {
        jobDetailHighlighter.unmark(pane);
      }
      return;
    }

    const { company, position, description } = extractJobDetailsInfo(pane);
    const match =
      findMatch(highlightWords, position) ||
      findMatch(highlightWords, company) ||
      findMatch(highlightWords, description);

    if (match) {
      jobDetailHighlighter.mark(pane, match, highlightWords);
    } else if (pane.hasAttribute(jobDetailHighlighter.markedAttr)) {
      jobDetailHighlighter.unmark(pane);
    }
  }

  function applyAllFilters({ full = false, mutations = null } = {}) {
    // Highlight resolves first: a root matching a highlight word is exempt
    // from hiding even if it also matches a blocked word - highlighting
    // always wins. The hide passes below read each highlighter's
    // markedAttr, so they must run after.
    applyFeedHighlight(full, mutations);
    applyJobCardHighlight(full, mutations);
    applyJobDetailHighlight();
    applyFeedFilter(full, mutations);
    applyJobCardFilter(full, mutations);
    applyJobDetailFilter();
  }

  function scheduleApply(mutations) {
    if (mutations) pendingMutations.push(...mutations);
    if (rescanScheduled) return;
    rescanScheduled = true;
    setTimeout(() => {
      rescanScheduled = false;
      const batch = pendingMutations;
      pendingMutations = [];
      applyAllFilters({ mutations: batch });
    }, 150);
  }

  injectHighlightStyles();

  // Initial load of the word lists.
  chrome.storage.sync.get(
    {
      blockedWords: [],
      blockedCompanies: [],
      blockedPositions: [],
      blockedJobDescriptions: [],
      blockedCountries: [],
      highlightWords: [],
      revealHidden: false,
    },
    (data) => {
      blockedWords = normalize(data.blockedWords);
      blockedCompanies = normalize(data.blockedCompanies);
      blockedPositions = normalize(data.blockedPositions);
      blockedJobDescriptions = normalize(data.blockedJobDescriptions);
      blockedCountries = normalize(data.blockedCountries);
      highlightWords = normalize(data.highlightWords);
      revealHidden = Boolean(data.revealHidden);
      applyAllFilters({ full: true });
    }
  );

  // Instant re-apply when a list changes in the popup.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;

    let changed = false;
    if (changes.blockedWords) {
      blockedWords = normalize(changes.blockedWords.newValue);
      changed = true;
    }
    if (changes.blockedCompanies) {
      blockedCompanies = normalize(changes.blockedCompanies.newValue);
      changed = true;
    }
    if (changes.blockedPositions) {
      blockedPositions = normalize(changes.blockedPositions.newValue);
      changed = true;
    }
    if (changes.blockedJobDescriptions) {
      blockedJobDescriptions = normalize(changes.blockedJobDescriptions.newValue);
      changed = true;
    }
    if (changes.blockedCountries) {
      blockedCountries = normalize(changes.blockedCountries.newValue);
      changed = true;
    }
    if (changes.highlightWords) {
      highlightWords = normalize(changes.highlightWords.newValue);
      changed = true;
    }
    if (changes.revealHidden) {
      revealHidden = Boolean(changes.revealHidden.newValue);
      changed = true;
    }
    if (changed) applyAllFilters({ full: true });
  });

  // LinkedIn is a SPA with infinite-scroll feed/results - watch for new content.
  const observer = new MutationObserver(scheduleApply);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
})();
