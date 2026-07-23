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
  let rescanScheduled = false;
  let pendingMutations = [];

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
        if (match) {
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
      if (match) {
        feedHider.hide(root, match);
      } else {
        feedHider.markScanned(root);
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

    const paragraphs = [...root.querySelectorAll("p")]
      .map((p) => p.textContent.trim())
      .filter(Boolean);
    if (!position) position = paragraphs[0] || "";
    const company = paragraphs[1] || "";

    return { position: position.toLowerCase(), company: company.toLowerCase() };
  }

  function extractJobDetailsInfo(pane) {
    const companyLink = pane.querySelector('a[href*="/company/"]');
    const titleLink = pane.querySelector('a[href*="/jobs/view/"]');
    const aboutSection = pane.querySelector('[id^="JobDetails_AboutTheJob_"]');

    return {
      company: (companyLink?.textContent || "").trim().toLowerCase(),
      position: (titleLink?.textContent || "").trim().toLowerCase(),
      description: (aboutSection?.textContent || "").trim().toLowerCase(),
    };
  }

  function applyJobCardFilter(full, mutations) {
    const hasFilters = blockedPositions.length > 0 || blockedCompanies.length > 0;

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
        const { position, company } = extractJobCardInfo(root);
        const match =
          findMatch(blockedPositions, position) || findMatch(blockedCompanies, company);
        if (match) {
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
      const { position, company } = extractJobCardInfo(root);
      const match =
        findMatch(blockedPositions, position) || findMatch(blockedCompanies, company);
      if (match) {
        jobCardHider.hide(root, match);
      } else {
        jobCardHider.markScanned(root);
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

    const { company, position, description } = extractJobDetailsInfo(pane);
    const match =
      findMatch(blockedPositions, position) ||
      findMatch(blockedCompanies, company) ||
      findMatch(blockedJobDescriptions, description);

    if (match) {
      jobDetailHider.hide(pane, match);
    } else if (pane.hasAttribute(jobDetailHider.hiddenAttr)) {
      jobDetailHider.unhide(pane);
    }
  }

  function applyAllFilters({ full = false, mutations = null } = {}) {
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

  // Initial load of the word lists.
  chrome.storage.sync.get(
    {
      blockedWords: [],
      blockedCompanies: [],
      blockedPositions: [],
      blockedJobDescriptions: [],
    },
    (data) => {
      blockedWords = normalize(data.blockedWords);
      blockedCompanies = normalize(data.blockedCompanies);
      blockedPositions = normalize(data.blockedPositions);
      blockedJobDescriptions = normalize(data.blockedJobDescriptions);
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
    if (changed) applyAllFilters({ full: true });
  });

  // LinkedIn is a SPA with infinite-scroll feed/results - watch for new content.
  const observer = new MutationObserver(scheduleApply);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
})();
