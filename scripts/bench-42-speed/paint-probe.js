/* global window, document, CSS, HTMLElement, innerHeight, innerWidth, performance, requestAnimationFrame */
(function installPaintProbe() {
  const rootFor = (session) =>
    document.querySelector(
      '[data-conversation-session="' + CSS.escape(session) + '"]',
    );
  const visibleStyle = (node) =>
    node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const intersects = (ancestor, box) => {
    let left = Math.max(0, box.left);
    let top = Math.max(0, box.top);
    let right = Math.min(innerWidth, box.right);
    let bottom = Math.min(innerHeight, box.bottom);
    for (
      let clip = ancestor;
      clip && left < right && top < bottom;
      clip = clip.parentElement
    ) {
      const { overflowX, overflowY } = window.getComputedStyle(clip);
      if (overflowX === 'visible' && overflowY === 'visible') continue;
      const bounds = clip.getBoundingClientRect();
      const x = bounds.left + clip.clientLeft;
      const y = bounds.top + clip.clientTop;
      if (overflowX !== 'visible') {
        left = Math.max(left, x);
        right = Math.min(right, x + clip.clientWidth);
      }
      if (overflowY !== 'visible') {
        top = Math.max(top, y);
        bottom = Math.min(bottom, y + clip.clientHeight);
      }
    }
    return left < right && top < bottom;
  };
  const visible = (node) =>
    node instanceof HTMLElement &&
    visibleStyle(node) &&
    intersects(node.parentElement, node.getBoundingClientRect());

  function visibleText(block) {
    if (!visible(block)) return false;
    const walker = document.createTreeWalker(
      block,
      window.NodeFilter.SHOW_TEXT,
    );
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!node.textContent.trim() || !parent || !visibleStyle(parent))
        continue;
      range.selectNodeContents(node);
      if ([...range.getClientRects()].some((box) => intersects(parent, box)))
        return true;
    }
    return false;
  }
  const clean = (text) => text.replace(/\s+/gu, ' ').trim();
  let active;
  function sampleSchedule(run, elapsed) {
    if (!run.schedule) return;
    const cards = [
      ...run.root.querySelectorAll('[data-tool="schedule_create"]'),
    ].filter(
      (card) =>
        !run.priorCards.has(card) &&
        visible(card) &&
        [...card.querySelectorAll('span')].some(
          (name) =>
            clean(name.textContent) === run.schedule && visibleText(name),
        ) &&
        [...card.querySelectorAll('button')].some(
          (button) => visible(button) && !button.disabled,
        ),
    );
    const card = cards.length === 1 ? cards[0] : undefined;
    const turn = card
      ?.closest('[data-turn-tail]')
      ?.getAttribute('data-turn-tail');
    if (
      turn &&
      run.scheduleSeen?.card === card &&
      run.scheduleSeen.turn === turn &&
      !run.schedulePaint.has(turn)
    )
      run.schedulePaint.set(turn, elapsed);
    run.scheduleSeen = card && { card, turn };
  }

  function sample(run) {
    if (active !== run || run.started === undefined) return;
    const elapsed = performance.now() - run.started;
    run.foreground &&= document.visibilityState === 'visible';
    sampleSchedule(run, elapsed);
    const turns = new Map();
    for (const reply of run.root.querySelectorAll(
      '[data-chat-flow-kind="assistant-step"][data-chat-turn]',
    )) {
      const turn = reply.getAttribute('data-chat-turn');
      if (run.prior.has(turn)) continue;
      const previous = turns.get(turn) ?? {
        text: '',
        streaming: false,
        textVisible: false,
        lastBlockVisible: false,
      };
      for (const block of reply.querySelectorAll(
        '[class*="_markdown"],.markdown',
      )) {
        if (
          block.closest(
            '[data-chat-group-part="reasoning"],[data-turn-process-inline]',
          )
        )
          continue;
        const text = block.innerText;
        if (!text.trim()) continue;
        previous.text += text;
        previous.lastBlockVisible = visibleText(block);
        previous.textVisible ||= previous.lastBlockVisible;
      }
      previous.streaming ||= Boolean(
        reply.querySelector('[data-streaming="true"]'),
      );
      turns.set(turn, previous);
    }
    for (const [turn, marks] of run.seen) {
      if (!turns.has(turn)) {
        marks.text = false;
        marks.done = false;
      }
    }
    for (const [turn, rendered] of turns) {
      const marks = run.seen.get(turn) ?? { text: false, done: false };
      const body = clean(rendered.text);
      const text =
        rendered.textVisible &&
        body.length > 0 &&
        run.expected.startsWith(body);
      const tail = run.root.querySelector(
        '[data-turn-tail="' + CSS.escape(turn) + '"][data-actions-reveal]',
      );
      const editor = run.root.querySelector(
        '[data-composer-input][contenteditable="true"]',
      );
      const done =
        body === run.expected &&
        rendered.lastBlockVisible &&
        !rendered.streaming &&
        visible(tail) &&
        visible(editor) &&
        !editor.closest('[inert],[hidden],[aria-disabled="true"]');
      if (marks.text && text) marks.first ??= elapsed;
      if (marks.done && done) marks.final ??= elapsed;
      marks.text = text;
      marks.done = done;
      run.seen.set(turn, marks);
    }
    requestAnimationFrame(() => sample(run));
  }
  window.__bench42Paint = {
    arm(button, config) {
      const root = rootFor(config.session);
      if (!root || !root.contains(button)) throw Error('BENCH_COMPOSER_ROOT');
      active = {
        button,
        root,
        session: config.session,
        expected: clean(config.expected),
        schedule: config.schedule,
        schedulePaint: new Map(),
        priorCards: config.schedule
          ? new Set(root.querySelectorAll('[data-tool="schedule_create"]'))
          : undefined,
        prior: new Set(
          [...root.querySelectorAll('[data-chat-turn]')].map((node) =>
            node.getAttribute('data-chat-turn'),
          ),
        ),
        foreground: document.visibilityState === 'visible',
        seen: new Map(),
      };
    },
    read(turn) {
      if (!active || active.started === undefined) return;
      active.foreground &&= document.visibilityState === 'visible';
      const marks =
        turn === undefined ? undefined : active.seen.get(String(turn));
      const schedulePaintedMs = active.schedulePaint.get(String(turn));
      return {
        actionEpochMs: performance.timeOrigin + active.started,
        observedElapsedMs: performance.now() - active.started,
        firstTextMs: marks?.first,
        finishedPaintMs: marks?.final,
        ...(schedulePaintedMs !== undefined && {
          schedulePaintedMs,
        }),
        foreground: active.foreground,
      };
    },
    stop() {
      active = undefined;
    },
  };
  document.addEventListener('visibilitychange', () => {
    if (active?.started !== undefined)
      active.foreground &&= document.visibilityState === 'visible';
  });
  document.addEventListener(
    'click',
    (event) => {
      const run = active;
      if (!run || !event.isTrusted || run.started !== undefined) return;
      const root = rootFor(run.session);
      const button = event
        .composedPath()
        .find(
          (node) => node instanceof HTMLElement && node.tagName === 'BUTTON',
        );
      if (!button || !root?.contains(button)) return;
      if (
        button !== run.button &&
        button.getAttribute('aria-label') !== '发送消息' &&
        button.textContent?.trim() !== '发送消息'
      )
        return;
      run.root = root;
      run.started = performance.now();
      run.foreground = document.visibilityState === 'visible';
      requestAnimationFrame(() => sample(run));
    },
    { capture: true },
  );
})();
