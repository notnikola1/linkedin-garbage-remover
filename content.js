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

  // --- Shared item-root resolution -----------------------------------------
  // Every surface LinkedIn has migrated to SDUI (feed posts, job cards) now
  // renders the same shape: the only node we can reliably identify - a
  // role="listitem", a componentkey - sits a few levels *inside* the visible
  // item, buried under a chain of single-child wrapper divs, at least one of
  // which is a display:contents shim that generates no box at all.
  //
  // That breaks both of the things we do to an item if we act on the
  // identified node directly: hiding it leaves the wrappers behind as an empty
  // shell (their own borders/margins/gap still take up space), and outlining
  // it draws inside the card rather than around it. So from any identified
  // node we climb up through wrappers that contain nothing but this one item
  // and treat the outermost as the item's root.
  //
  // Guards, in order: never leave the document, never absorb a wrapper that
  // holds siblings (that's the list container - taking it would hide every
  // other item with it), never step into list/page scaffolding, and never
  // climb more than CLIMB_LIMIT levels even if all of the above pass.
  const CLIMB_STOP_SELECTOR =
    'body,main,section,ul,ol,[role="list"],[role="feed"],[role="main"],[data-sdui-screen]';
  const CLIMB_LIMIT = 4;

  function outermostWrapperOf(el) {
    let root = el;
    for (let i = 0; i < CLIMB_LIMIT; i++) {
      const parent = root.parentElement;
      if (
        !parent ||
        parent.childElementCount !== 1 ||
        parent.matches(CLIMB_STOP_SELECTOR)
      ) {
        break;
      }
      root = parent;
    }
    return root;
  }

  // An element with display:contents generates no box of its own, so
  // position/outline are silent no-ops on it and an absolutely-positioned
  // ::after skips it entirely - anchoring to some much larger ancestor and
  // washing far more than the one item. Both of LinkedIn's shim flavours
  // announce themselves in the markup (a data attribute on the new SDUI one,
  // an inline style on the older feed lazy-mount wrapper), so this is decided
  // structurally rather than via getComputedStyle - which would otherwise
  // report "none" for an item we are in the middle of unhiding.
  function generatesNoBox(el) {
    return (
      el.getAttribute("data-display-contents") === "true" ||
      el.style.display === "contents"
    );
  }

  // Nearest descendant-or-self of root that actually renders a box - the
  // element visual treatment (outline, wash overlay) has to go on.
  function boxElementOf(root) {
    let el = root;
    for (let i = 0; i < CLIMB_LIMIT; i++) {
      if (!generatesNoBox(el)) break;
      const child = el.firstElementChild;
      if (!child) break;
      el = child;
    }
    return el;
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
  // Hiding is done purely by setting hiddenAttr - the injected stylesheet
  // turns that attribute into display:none !important (see injectStyles).
  // Nothing touches root.style, which matters twice over: we never have to
  // save/restore whatever inline display LinkedIn had put there, and
  // generatesNoBox() can keep reading root.style.display as the truth about
  // the element rather than seeing a "none" we wrote ourselves. An important
  // author rule still outranks a normal inline declaration, so LinkedIn's own
  // inline "display: contents" doesn't win the element back.
  function makeHider(hiddenAttr, scannedAttr) {
    return {
      hiddenAttr,
      scannedAttr,
      hide(root, word) {
        root.setAttribute(hiddenAttr, word);
        root.removeAttribute(scannedAttr);
      },
      unhide(root) {
        root.removeAttribute(hiddenAttr);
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
  // Matched against the same title line as blockedPositions - two independent
  // vocabularies over one field, so seniority words and the tag junk LinkedIn
  // crams into titles can be curated (and cleared) separately.
  let blockedJobTitles = [];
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

  // Carries the visual treatment (outline + wash overlay). Kept separate from
  // the marked-root attributes so the CSS is one rule for every surface
  // instead of a per-surface list of selectors that has to be re-guessed every
  // time LinkedIn reshuffles its wrappers.
  const HIGHLIGHT_BOX_ATTR = "data-liwb-highlight-box";

  function makeHighlighter(markedAttr, scannedAttr) {
    return {
      markedAttr,
      scannedAttr,
      mark(root, word, words) {
        root.setAttribute(markedAttr, word);
        root.removeAttribute(scannedAttr);
        boxElementOf(root).setAttribute(HIGHLIGHT_BOX_ATTR, "");
        wrapMatches(root, words);
      },
      unmark(root) {
        root.removeAttribute(markedAttr);
        root.removeAttribute(HIGHLIGHT_BOX_ATTR);
        for (const box of root.querySelectorAll(`[${HIGHLIGHT_BOX_ATTR}]`)) {
          box.removeAttribute(HIGHLIGHT_BOX_ATTR);
        }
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

  // The extension's whole visual footprint, in one stylesheet.
  //
  // Hiding: every hider's hiddenAttr listed once. !important is what lets this
  // outrank LinkedIn's own inline display declarations on the wrappers we mark.
  //
  // Highlighting: washes the post/card in color via an absolutely-positioned
  // overlay rather than setting background-color directly - LinkedIn's actual
  // white "card" background usually lives on a descendant, not the root we
  // mark, so a plain background-color would end up hidden underneath it. The
  // overlay sits visually on top instead (pointer-events: none keeps every
  // click/hover on the real post working normally). Both rules key off the
  // single HIGHLIGHT_BOX_ATTR that mark() puts on boxElementOf(root), so
  // neither needs to know which surface it is decorating or how deep LinkedIn
  // currently buries the rendered box.
  function injectStyles() {
    const style = document.createElement("style");
    style.textContent = `
      [data-liwb-hidden],
      [data-liwb-job-card-hidden],
      [data-liwb-job-detail-hidden] {
        display: none !important;
      }
      [${HIGHLIGHT_BOX_ATTR}] {
        position: relative;
        outline: 2px solid rgba(217, 119, 6, 0.9);
        outline-offset: -2px;
        border-radius: 8px;
      }
      [${HIGHLIGHT_BOX_ATTR}]::after {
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

  const feedHider = makeHider("data-liwb-hidden", "data-liwb-scanned");

  // LinkedIn's feed DOM has changed over time; cover every variant.
  // 2026 SDUI feed: obfuscated class names, posts are div[role="listitem"]
  // carrying a componentkey, nested inside plain wrapper divs.
  // 2025 feed: same div[role="listitem"], wrapped by a div[data-lazy-mount-id].
  // Classic feed: .feed-shared-update-v2 / div[data-id^="urn:li:activity"].
  //
  // The listitem rule used to be scoped to `main div[role="listitem"]`. The
  // SDUI feed no longer puts posts under a <main>, so that scope silently
  // matched nothing and the whole feed filter stopped running - posts came
  // back without even a data-liwb-scanned marker on them. Matching listitems
  // document-wide is the more durable choice: this content script only runs on
  // LinkedIn, and a blocked word turning up in some other list is a thing the
  // user asked to not see either way.
  const CANDIDATE_SELECTOR = [
    'div[role="listitem"]',
    "div.feed-shared-update-v2",
    'div[data-id^="urn:li:activity"]',
  ].join(",");

  // Hide the outermost wrapper of the post so no empty shell remains.
  function postRootOf(el) {
    return el.closest("div[data-lazy-mount-id]") || outermostWrapperOf(el);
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
  // Company, position, job-title and country words apply to both; description
  // words only apply to the details pane, since the results list doesn't show
  // the job body.

  const jobCardHider = makeHider(
    "data-liwb-job-card-hidden",
    "data-liwb-job-card-scanned"
  );
  const jobDetailHider = makeHider(
    "data-liwb-job-detail-hidden",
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

  // The 2026 job list dropped the <li> wrappers: a card is now a plain <div>
  // (the one carrying the border/background) around a display:contents shim,
  // with componentkey on *two* nested nodes inside it. The shared climb
  // collapses both of those onto the same card root - previously one card
  // resolved to two different roots and so got scanned, hidden and highlighted
  // twice over, stacking two translucent overlays.
  function jobCardRootOf(el) {
    return (
      el.closest("li[data-occludable-job-id]") ||
      el.closest("li") ||
      outermostWrapperOf(el)
    );
  }

  function jobCardRootFromMutationTarget(target) {
    const el = target.nodeType === 1 ? target : target.parentElement;
    if (!el) return null;
    const candidate = el.closest(JOB_CARD_SELECTOR);
    return candidate ? jobCardRootOf(candidate) : null;
  }

  // Most card lines are rendered twice - a screen-reader copy followed by an
  // aria-hidden visual copy ("Posted 2 days ago" + "2 days ago") - so plain
  // textContent comes back doubled. Reading the accessible text drops the
  // duplicate half.
  function accessibleText(el) {
    let out = "";
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        out += node.textContent;
      } else if (
        node.nodeType === Node.ELEMENT_NODE &&
        node.getAttribute("aria-hidden") !== "true"
      ) {
        out += accessibleText(node);
      }
    }
    return out;
  }

  // Falls back to raw text for the rare line whose entire body is aria-hidden.
  function cardLineText(el) {
    return accessibleText(el).trim() || (el.textContent || "").trim();
  }

  function extractJobCardInfo(root) {
    const dismissBtn = root.querySelector(
      'button[aria-label^="Dismiss "][aria-label$=" job"]'
    );
    const label = dismissBtn ? dismissBtn.getAttribute("aria-label") : "";
    let position = label ? label.slice("Dismiss ".length, -" job".length) : "";

    // Card layout is a run of short lines - title, company, location
    // (e.g. "Belgrade, Serbia" / "Remote") - followed by whatever extras
    // LinkedIn is currently appending: salary, "Posted 2 days ago", a " · "
    // separator, "Easy Apply". Company and location are read relative to the
    // title line rather than at fixed indices, so a promo/badge line rendered
    // above the title doesn't shift them. Title itself comes from the dismiss
    // button label when present; the first line is only a fallback for it.
    const lines = [...root.querySelectorAll("p")].map(cardLineText).filter(Boolean);

    let titleIndex = position
      ? lines.findIndex((line) => line.toLowerCase().includes(position.toLowerCase()))
      : -1;
    if (titleIndex === -1) titleIndex = 0;
    if (!position) position = lines[titleIndex] || "";

    const company = lines[titleIndex + 1] || "";
    const location = lines[titleIndex + 2] || "";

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
      findMatch(blockedJobTitles, position) ||
      findMatch(blockedCompanies, company) ||
      findMatch(blockedCountries, location)
    );
  }

  function applyJobCardFilter(full, mutations) {
    const hasFilters =
      blockedPositions.length > 0 ||
      blockedJobTitles.length > 0 ||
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
      findMatch(blockedJobTitles, position) ||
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

  injectStyles();

  // Initial load of the word lists.
  chrome.storage.sync.get(
    {
      blockedWords: [],
      blockedCompanies: [],
      blockedPositions: [],
      blockedJobTitles: [],
      blockedJobDescriptions: [],
      blockedCountries: [],
      highlightWords: [],
      revealHidden: false,
    },
    (data) => {
      blockedWords = normalize(data.blockedWords);
      blockedCompanies = normalize(data.blockedCompanies);
      blockedPositions = normalize(data.blockedPositions);
      blockedJobTitles = normalize(data.blockedJobTitles);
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
    if (changes.blockedJobTitles) {
      blockedJobTitles = normalize(changes.blockedJobTitles.newValue);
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
