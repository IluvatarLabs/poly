// Shared chat scroll controller for main conversations (`conversation.js`) and side chats (`side.js`).
// Replaces the competing scroll mechanisms (`stickToEnd`, `holdSight`, `createScrollSettler`, and duplicate
// `ResizeObserver`s) with one explicit `following` state, one programmatic-write guard (`writeScroll`), and one
// `ResizeObserver` tracking content-box width and height.

export const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']);

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]';

function innerScrollable(target, scroller) {
  for (let node = target instanceof Element ? target : null; node && node !== scroller; node = node.parentElement) {
    const style = getComputedStyle(node);
    if ((style.overflowY === 'auto' || style.overflowY === 'scroll')
      && (node.scrollTop > 0 || style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none')) {
      return true;
    }
  }
  return false;
}

function isVisibleAnchor(node) {
  return Boolean(node && node.isConnected && node.checkVisibility() && node.getBoundingClientRect().height > 0);
}

export function createChatScroll(scroller, opts = {}) {
  const {
    bodyKeys = null,
    hasEarlier = () => false,
    hasLater = () => false,
    selectionHeld = () => false,
    endBand = 32,
    onUserScroll = null,
    onWheelEdge = null,
    onKeyEdge = null,
    onHide = null,
    onRestore = null,
    onHeightShrinkFollowing = null,
    onProgrammaticScroll = null,
    // Whether a change of height keeps the distance from the end, as where a phone's keyboard comes and goes.
    holdsEnd = () => false,
  } = opts;

  let disposed = false;
  let following = true;
  let goingUp = false;
  let expectedTop = null;
  let expectedExpiry = 0;
  let toggleSyncFrame = 0;
  let pendingRestore = null;
  let lastTop = scroller.scrollTop;
  let lastScrollHeight = scroller.scrollHeight;
  let lastMaxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  let lastHeight = scroller.clientHeight;
  // The distance from the end at that height (`holdsEnd`).
  let gap = 0;
  let lastContentWidth = 0;
  let visible = scroller.clientHeight > 0;
  let touchStartY = null;
  let touchMinY = null;

  const endOffset = () => Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const fromEnd = () => Math.max(0, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight);
  const noteGap = () => { if (scroller.clientHeight === lastHeight) gap = fromEnd(); };
  const canScrollUp = () => scroller.scrollTop > 0 || hasEarlier();

  const clearExpected = () => {
    expectedTop = null;
    if (expectedExpiry) {
      cancelAnimationFrame(expectedExpiry);
      expectedExpiry = 0;
    }
  };

  const armExpected = target => {
    clearExpected();
    expectedTop = target;
    expectedExpiry = requestAnimationFrame(() => {
      expectedExpiry = requestAnimationFrame(() => {
        expectedExpiry = 0;
        expectedTop = null;
      });
    });
  };

  function cancelRestore() {
    pendingRestore?.cancel();
  }

  function syncMetrics() {
    const sh = scroller.scrollHeight;
    const ch = scroller.clientHeight;
    lastTop = scroller.scrollTop;
    lastScrollHeight = sh;
    lastMaxScroll = Math.max(0, sh - ch);
    noteGap();
  }

  function writeScroll(fn) {
    const before = scroller.scrollTop;
    fn();
    const after = scroller.scrollTop;
    const sh = scroller.scrollHeight;
    const max = Math.max(0, sh - scroller.clientHeight);
    lastTop = after;
    lastScrollHeight = sh;
    lastMaxScroll = max;
    noteGap();
    if (Math.abs(after - before) > 0.5) {
      armExpected(after);
      onProgrammaticScroll?.(after);
    }
    return after;
  }

  function release() {
    cancelRestore();
    following = false;
  }

  function take() {
    cancelRestore();
    following = true;
    goingUp = false;
    syncMetrics();
  }

  function leave() {
    cancelRestore();
    following = false;
    goingUp = false;
    syncMetrics();
  }

  function navigate() {
    release();
  }

  function toEnd(beforeScroll = null) {
    cancelRestore();
    following = true;
    goingUp = false;
    beforeScroll?.();
    writeScroll(() => { scroller.scrollTop = endOffset(); });
  }

  function restore(targetFn, { maxFrames = 20, onEnd = null } = {}) {
    cancelRestore();
    const run = {
      hold: targetFn === null,
      cancelled: false,
      frame: 0,
      cancel() {
        if (run.cancelled) return;
        run.cancelled = true;
        if (run.frame) {
          cancelAnimationFrame(run.frame);
          run.frame = 0;
        }
        if (pendingRestore === run) pendingRestore = null;
      },
    };
    pendingRestore = run;
    if (targetFn === null) return run;

    let frames = 0;
    let stable = 0;
    const finish = () => {
      run.cancel();
      onEnd?.();
    };
    const reconcile = () => {
      if (run.cancelled || disposed) return;
      const offset = scroller.clientHeight ? targetFn() : undefined;
      frames += 1;
      if (offset === undefined || frames > maxFrames) return finish();
      if (Math.abs(scroller.scrollTop - offset) > 1) {
        stable = 0;
        writeScroll(() => { scroller.scrollTop = offset; });
      } else if (++stable >= 2) {
        return finish();
      }
      run.frame = requestAnimationFrame(reconcile);
    };
    reconcile();
    return run;
  }

  function stay(held, resolveAnchor) {
    if (!held || !scroller.clientHeight) return false;
    const kept = typeof resolveAnchor === 'function' ? resolveAnchor(held) : held.node;
    if (!isVisibleAnchor(kept)) return false;
    const delta = kept.getBoundingClientRect().top - scroller.getBoundingClientRect().top - held.offset;
    if (Math.abs(delta) >= 1) {
      writeScroll(() => { scroller.scrollBy({ top: Math.round(delta), behavior: 'instant' }); });
    } else {
      syncMetrics();
    }
    return true;
  }

  function revealCard(node) {
    if (!node || !scroller.clientHeight) return;
    const frame = scroller.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const intersects = box.top < frame.bottom && box.bottom > frame.top;
    if (!following && !intersects) return;
    const under = box.bottom + 24 - frame.bottom;
    if (under > 0) {
      const by = Math.min(under, Math.max(0, box.top - frame.top));
      if (by > 0.5) writeScroll(() => { scroller.scrollTop += by; });
    }
  }

  const onScroll = () => {
    if (disposed) return;
    const top = scroller.scrollTop;
    const sh = scroller.scrollHeight;
    const ch = scroller.clientHeight;
    const maxScroll = Math.max(0, sh - ch);
    const dTop = top - lastTop;
    const dh = sh - lastScrollHeight;
    const dMax = maxScroll - lastMaxScroll;
    lastTop = top;
    lastScrollHeight = sh;
    lastMaxScroll = maxScroll;
    if (!ch) return;
    noteGap();

    if (expectedTop !== null && Math.abs(top - expectedTop) <= 1.5) {
      clearExpected();
      return;
    }
    // Browser bottom-clamp when viewport grows or content shrinks near the end: clamps only decrease/hold scrollTop,
    // never increase it (a user scrolling down to the end after a below-viewport shrink must still re-arm follow).
    if (dMax < -1 && dTop <= 0 && top >= maxScroll - 1) return;
    // Native `overflow-anchor` adjustment: ignore for both upward release and downward re-arm.
    if (Math.abs(dTop) > 1 && Math.abs(dh) > 1 && Math.abs(dTop - dh) <= 2) return;

    const moved = Math.abs(dTop) > 1;
    if (dTop < -1) {
      clearExpected();
      release();
      goingUp = true;
    } else if (dTop > 1) {
      clearExpected();
      cancelRestore();
      goingUp = false;
      if (!following && !hasLater() && fromEnd() <= endBand) following = true;
    }
    onUserScroll?.({ top, goingUp, moved, following });
  };

  const onWheel = event => {
    if (disposed || event.ctrlKey) return;
    if (innerScrollable(event.target, scroller)) return;
    if (!event.shiftKey && event.deltaY < 0) {
      if (canScrollUp()) {
        release();
        goingUp = true;
      }
    } else if (!event.shiftKey && event.deltaY > 0) {
      cancelRestore();
    }
    if (event.deltaY !== 0) onWheelEdge?.(event);
  };

  const onTouchStart = event => {
    const y = event.touches[0]?.clientY ?? null;
    touchStartY = y;
    touchMinY = y;
  };

  const onTouchMove = event => {
    const y = event.touches[0]?.clientY ?? null;
    if (touchMinY === null || y === null) return;
    if (innerScrollable(event.target, scroller)) return;
    if (y < touchMinY) touchMinY = y;
    else if (y > touchMinY + 10) {
      if (canScrollUp()) {
        release();
        goingUp = true;
      }
    }
    if (touchStartY !== null && Math.abs(y - touchStartY) > 10) cancelRestore();
  };

  const onPointerDown = () => {
    if (!disposed) cancelRestore();
  };

  const keyTarget = bodyKeys ? document : scroller;
  const onKeyDown = event => {
    if (disposed || event.defaultPrevented || event.ctrlKey || event.isComposing) return;
    const cmdUp = event.metaKey && !event.altKey && !event.shiftKey && event.key === 'ArrowUp';
    const optUp = event.altKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowUp';
    const plainUp = !event.metaKey && !event.altKey
      && (event.key === ' ' ? event.shiftKey : !event.shiftKey && (event.key === 'PageUp' || event.key === 'ArrowUp' || event.key === 'Home'));
    const isUp = cmdUp || optUp || plainUp;
    const isNavKey = isUp || (!event.metaKey && !event.altKey && SCROLL_KEYS.has(event.key));
    if (!isNavKey) return;

    const inScroller = scroller.contains(event.target);
    const ownBase = inScroller
      ? !event.target.closest?.(EDITABLE_SELECTOR)
      : Boolean(bodyKeys) && event.target === document.body && bodyKeys();
    if (!ownBase) return;

    // Plain ArrowUp on document.body does not scroll in WebKit (PageUp and Cmd+ArrowUp do).
    if (isUp) {
      if (inScroller || event.key !== 'ArrowUp' || cmdUp) {
        if (canScrollUp()) {
          release();
          goingUp = true;
        }
        onKeyEdge?.(event, true);
      }
      return;
    }
    cancelRestore();
    if (event.key === 'PageDown' || event.key === 'End' || event.key === 'ArrowDown' || (event.key === ' ' && !event.shiftKey)) {
      goingUp = false;
      onKeyEdge?.(event, false);
    }
  };

  const onTabMoved = () => {
    if (disposed || !scroller.clientHeight) return;
    onRestore?.({ reason: 'tab-moved' });
  };

  // Manual `<details>` folds inside the scroller can change `scrollHeight`/`maxScroll` without triggering `render()`.
  // Sync metrics on the next frame (after any native `overflow-anchor` scroll event from the toggle itself lands).
  const onDetailsToggle = event => {
    if (disposed || !(event.target instanceof HTMLDetailsElement)) return;
    if (toggleSyncFrame) cancelAnimationFrame(toggleSyncFrame);
    toggleSyncFrame = requestAnimationFrame(() => {
      toggleSyncFrame = 0;
      if (!disposed) syncMetrics();
    });
  };

  const observer = new ResizeObserver(entries => {
    if (disposed) return;
    const entry = entries[entries.length - 1];
    const height = scroller.clientHeight;
    const contentWidth = entry?.contentRect?.width ?? 0;
    if (!height) {
      if (visible) {
        visible = false;
        lastHeight = 0;
        onHide?.();
      }
      return;
    }
    if (!visible) {
      visible = true;
      lastHeight = height;
      if (contentWidth > 0) lastContentWidth = contentWidth;
      onRestore?.({ reason: 'shown' });
      return;
    }
    if (contentWidth > 0 && lastContentWidth > 0 && Math.abs(contentWidth - lastContentWidth) > 0.5) {
      lastContentWidth = contentWidth;
      lastHeight = height;
      onRestore?.({ reason: 'rewrap' });
      return;
    }
    if (contentWidth > 0) lastContentWidth = contentWidth;
    if (height === lastHeight) return;
    const shrank = height < lastHeight;
    const by = lastHeight - height;
    lastHeight = height;
    if (holdsEnd()) {
      // A view that grew may have been held back at its end by the browser already: then the distance is the one noted.
      const kept = !shrank && fromEnd() <= 1 ? Math.min(gap, -by) : Math.max(0, fromEnd() - by);
      if (!pendingRestore) writeScroll(() => { scroller.scrollTop = endOffset() - kept; });
      return;
    }
    if (shrank && following && !selectionHeld() && !pendingRestore) {
      onHeightShrinkFollowing?.();
    }
  });

  scroller.addEventListener('scroll', onScroll, { passive: true });
  scroller.addEventListener('wheel', onWheel, { passive: true });
  scroller.addEventListener('touchstart', onTouchStart, { passive: true });
  scroller.addEventListener('touchmove', onTouchMove, { passive: true });
  scroller.addEventListener('pointerdown', onPointerDown, { passive: true });
  scroller.addEventListener('tab-moved', onTabMoved);
  scroller.addEventListener('toggle', onDetailsToggle, true);
  keyTarget.addEventListener('keydown', onKeyDown);
  observer.observe(scroller);

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelRestore();
    clearExpected();
    if (toggleSyncFrame) {
      cancelAnimationFrame(toggleSyncFrame);
      toggleSyncFrame = 0;
    }
    observer.disconnect();
    scroller.removeEventListener('scroll', onScroll);
    scroller.removeEventListener('wheel', onWheel);
    scroller.removeEventListener('touchstart', onTouchStart);
    scroller.removeEventListener('touchmove', onTouchMove);
    scroller.removeEventListener('pointerdown', onPointerDown);
    scroller.removeEventListener('tab-moved', onTabMoved);
    scroller.removeEventListener('toggle', onDetailsToggle, true);
    keyTarget.removeEventListener('keydown', onKeyDown);
  }

  return {
    isFollowing: () => following,
    isGoingUp: () => goingUp,
    isRestoring: () => Boolean(pendingRestore),
    isVisible: () => visible && scroller.clientHeight > 0,
    fromEnd,
    endOffset,
    writeScroll,
    release,
    take,
    leave,
    navigate,
    toEnd,
    restore,
    cancelRestore,
    stay,
    revealCard,
    syncMetrics,
    dispose,
  };
}
