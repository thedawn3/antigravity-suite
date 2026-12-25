// Antigravity Context Capsule Renderer Engine（sub2api 风格对齐条 · 只读，零外网请求）
(function () {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.__agyContextCapsuleInstalled) return;
  window.__agyContextCapsuleInstalled = true;

  let ipcRenderer = null;
  try {
    ipcRenderer = require('electron').ipcRenderer;
  } catch (_) {
    return;
  }
  if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') return;

  const BAR_ID = 'agy-context-capsule-bar';
  const POPOVER_ID = 'agy-context-capsule-popover';
  const STYLE_ID = 'agy-context-capsule-style';
  const POLL_MS = 5000;
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const MODEL_TEXT_RE = /\b(gemini|claude|orchestrator|gpt|opus|sonnet|neon|hydrogen|carbon|flash)\b|模型|model/i;
  const BTW_CLASS_RE = /(?:^|[\s_-])btw(?:$|[\s_-])/i;

  let latestData = null;
  let popoverOpen = false;
  let mountTimer = null;
  let pollTimer = null;
  let lastConvId = '';
  // 锚点粘性锁与 DOM 写入去重状态，避免 /btw 双窗口下自激横跳与无效重排
  let lockedAnchor = null;
  let lastBarHtml = '';
  let resizeObserver = null;
  let observedContainer = null;
  let currentTier = 'full';

  function fmtTok(n) {
    const v = Number(n || 0);
    if (v >= 1000000000) return `${(v / 1000000000).toFixed(2)}B`;
    if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    return String(v);
  }

  function fmtReq(n) {
    const v = Number(n || 0);
    if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`;
    if (v >= 1000) return `${(v / 1000).toFixed(2)}k`;
    return String(v);
  }

  function fmtReset(sec, resetStatus) {
    if (resetStatus === 'pending') return '待刷新';
    if (resetStatus === 'now') return '现在';
    if (sec == null || !Number.isFinite(Number(sec))) return '-';
    const s = Math.max(0, Math.round(Number(sec)));
    if (s <= 0) return '现在';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
    return h > 0 ? `${h}h${m}m` : `${Math.max(1, m)}m`;
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function toneCls(pct) {
    if (pct >= 90) return 'crit';
    if (pct >= 75) return 'warn';
    return 'ok';
  }

  function extractConversationId() {
    try {
      const target = `${location.pathname || ''} ${location.search || ''} ${location.hash || ''}`;
      const m = UUID_RE.exec(target);
      return m ? m[0] : '';
    } catch (_) {
      return '';
    }
  }

  function safeComputedStyle(el) {
    try {
      if (typeof window.getComputedStyle === 'function') {
        return window.getComputedStyle(el);
      }
    } catch (_) {}
    return null;
  }

  /** 判断节点是否属于胶囊、浮层或注入样式自身 */
  function isOwnElement(node) {
    if (!node || typeof node !== 'object') return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return false;
    if (el.id === BAR_ID || el.id === POPOVER_ID || el.id === STYLE_ID) return true;
    if (typeof el.closest === 'function') {
      try {
        if (el.closest(`#${BAR_ID}, #${POPOVER_ID}`)) return true;
      } catch (_) {}
    }
    let cur = el.parentElement;
    while (cur) {
      if (cur.id === BAR_ID || cur.id === POPOVER_ID || cur.id === STYLE_ID) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  /** 判断单条 MutationRecord 是否完全由胶囊自身引起 */
  function isSelfMutationRecord(record) {
    if (!record) return true;
    if (isOwnElement(record.target)) return true;
    if (record.type === 'childList') {
      const added = record.addedNodes ? Array.from(record.addedNodes) : [];
      const removed = record.removedNodes ? Array.from(record.removedNodes) : [];
      const all = added.concat(removed);
      if (all.length > 0 && all.every((n) => isOwnElement(n))) {
        return true;
      }
    }
    return false;
  }

  function isElementVisible(el) {
    if (!el || el.isConnected === false) return false;
    const cs = safeComputedStyle(el);
    if (cs) {
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) {
        return false;
      }
    }
    if (typeof el.getBoundingClientRect !== 'function') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isHorizontalFlex(el) {
    const cs = safeComputedStyle(el);
    if (!cs) return false;
    const isFlex = cs.display === 'flex' || cs.display === 'inline-flex';
    if (!isFlex) return false;
    const dir = String(cs.flexDirection || 'row');
    return dir === 'row' || dir === 'row-reverse';
  }

  /** 识别 /btw、弹窗、高 z-index 浮层等次级输入容器 */
  function isSecondaryContainer(input, container) {
    const winW = Number(window.innerWidth) || 1280;
    let cur = container || input;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const role = typeof cur.getAttribute === 'function' ? cur.getAttribute('role') || '' : '';
      const ariaModal = typeof cur.getAttribute === 'function' ? cur.getAttribute('aria-modal') || '' : '';
      if (role === 'dialog' || ariaModal === 'true') return true;
      if (typeof cur.hasAttribute === 'function' && cur.hasAttribute('data-btw')) return true;

      const testId = typeof cur.getAttribute === 'function' ? cur.getAttribute('data-testid') || '' : '';
      const ariaLabel = typeof cur.getAttribute === 'function' ? cur.getAttribute('aria-label') || '' : '';
      const cls = typeof cur.className === 'string' ? cur.className : '';
      if (BTW_CLASS_RE.test(cls) || /btw/i.test(testId) || /btw/i.test(ariaLabel)) {
        return true;
      }

      const cs = safeComputedStyle(cur);
      if (cs && (cs.position === 'fixed' || cs.position === 'absolute')) {
        const z = parseInt(cs.zIndex, 10);
        if (Number.isFinite(z) && z >= 10 && typeof cur.getBoundingClientRect === 'function') {
          const r = cur.getBoundingClientRect();
          if (r.width > 0 && r.width < winW * 0.85) return true;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  }

  /** 在候选容器内查找可见的模型选择按钮（显式排除胶囊自身） */
  function findModelButtonIn(cur) {
    if (!cur || typeof cur.querySelectorAll !== 'function') return null;
    const buttons = cur.querySelectorAll('button, [role="button"], [role="combobox"]');
    for (const btn of buttons) {
      if (isOwnElement(btn)) continue;
      if (!isElementVisible(btn)) continue;
      const ariaLabel = typeof btn.getAttribute === 'function' ? btn.getAttribute('aria-label') || '' : '';
      const title = typeof btn.getAttribute === 'function' ? btn.getAttribute('title') || '' : '';
      const label = `${btn.textContent || ''} ${ariaLabel} ${title}`.trim();
      if (label && MODEL_TEXT_RE.test(label)) {
        const btnRect = btn.getBoundingClientRect();
        if (btnRect.width > 20 && btnRect.height > 12) {
          return btn;
        }
      }
    }
    return null;
  }

  /** 按容器可用宽度划分 full / compact / mini / micro 四档，保证窄屏全程单行零折行 */
  function computeWidthTier(width) {
    const w = Number(width || 0);
    if (w > 0 && w < 230) return 'micro';
    if (w > 0 && w < 370) return 'mini';
    if (w > 0 && w < 500) return 'compact';
    return 'full';
  }

  function applyBarTier(bar, container) {
    if (!bar) return;
    let width = 0;
    if (container) {
      width = Number(container.clientWidth) || 0;
      if (!width && typeof container.getBoundingClientRect === 'function') {
        width = container.getBoundingClientRect().width || 0;
      }
    }
    if (!width) width = Number(window.innerWidth) || 0;
    const tier = computeWidthTier(width);
    currentTier = tier;
    if (bar.dataset) {
      if (bar.dataset.tier !== tier) bar.dataset.tier = tier;
    } else if (typeof bar.setAttribute === 'function') {
      bar.setAttribute('data-tier', tier);
    }
  }

  function disconnectResizeObserver() {
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch (_) {}
    }
    observedContainer = null;
  }

  function observeContainerResize(container) {
    if (!container || typeof window.ResizeObserver !== 'function') return;
    if (observedContainer === container && resizeObserver) return;
    disconnectResizeObserver();
    try {
      resizeObserver = new window.ResizeObserver(() => {
        const bar = document.getElementById(BAR_ID);
        if (bar && observedContainer) {
          applyBarTier(bar, observedContainer);
          if (popoverOpen) positionPopover();
        }
      });
      resizeObserver.observe(container);
      observedContainer = container;
    } catch (_) {
      observedContainer = null;
    }
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${BAR_ID}, #${BAR_ID} *,
      #${POPOVER_ID}, #${POPOVER_ID} * {
        box-sizing: border-box;
      }
      #${BAR_ID} {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: nowrap;
        margin: 4px 2px 0;
        padding: 3px 8px;
        border-radius: 10px;
        font-size: 11px;
        line-height: 1.35;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        color: var(--muted-foreground, rgba(148, 163, 184, 0.95));
        background: color-mix(in srgb, var(--muted, rgba(127, 127, 127, 0.14)) 78%, transparent);
        border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
        cursor: pointer;
        user-select: none;
        width: fit-content;
        max-width: calc(100% - 4px);
        min-width: 0;
        overflow: hidden;
        position: relative;
        z-index: 20;
        transition: border-color 0.15s ease;
      }
      #${BAR_ID}:hover {
        border-color: var(--primary, #6366f1);
        color: var(--foreground, inherit);
      }
      #${BAR_ID} .agy-cap-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        display: inline-block;
        flex-shrink: 0;
        background: #22c55e;
      }
      #${BAR_ID} .agy-cap-dot.warn { background: #f59e0b; }
      #${BAR_ID} .agy-cap-dot.crit { background: #ef4444; }
      #${BAR_ID} .agy-cap-dot.stale { background: #94a3b8; }
      #${BAR_ID} .agy-cap-seg {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        white-space: nowrap;
        min-width: 0;
        max-width: 100%;
      }
      #${BAR_ID} .agy-cap-seg + .agy-cap-seg::before {
        content: "·";
        opacity: 0.45;
        margin-right: 3px;
      }
      #${BAR_ID} .agy-cap-caret {
        flex-shrink: 0;
        margin-left: 1px;
        opacity: 0.78;
      }
      #${BAR_ID} .agy-cap-strong { font-weight: 600; color: var(--foreground, inherit); }
      #${BAR_ID} .agy-mini-badge {
        padding: 0 5px;
        border-radius: 4px;
        font-size: 10px;
        font-weight: 600;
        background: rgba(99, 102, 241, 0.18);
        color: #818cf8;
      }
      #${BAR_ID} .agy-mini-badge.amber {
        background: rgba(245, 158, 11, 0.18);
        color: #fbbf24;
      }
      #${BAR_ID} .agy-mini-track {
        position: relative;
        display: inline-block;
        width: 34px;
        height: 5px;
        border-radius: 999px;
        background: rgba(148, 163, 184, 0.25);
        vertical-align: middle;
        margin: 0 2px;
        flex-shrink: 0;
      }
      #${BAR_ID} .agy-mini-fill {
        display: block;
        height: 100%;
        border-radius: 999px;
        background: #22c55e;
      }
      #${BAR_ID} .agy-mini-fill.warn { background: #f59e0b; }
      #${BAR_ID} .agy-mini-fill.crit { background: #ef4444; }
      #${BAR_ID} .agy-mini-tick {
        position: absolute;
        top: -2px;
        bottom: -2px;
        width: 1.5px;
        background: currentColor;
        opacity: 0.75;
      }
      /* compact 档（370~499px）：隐藏次要细项，保持单行清爽 */
      #${BAR_ID}[data-tier="compact"] .agy-cap-detail-tok,
      #${BAR_ID}[data-tier="compact"] .agy-cap-detail-rate {
        display: none;
      }
      #${BAR_ID}[data-tier="compact"] .agy-mini-track {
        width: 24px;
      }
      /* mini 档（230~369px）：精简标签与进度条，单行不折行 */
      #${BAR_ID}[data-tier="mini"] {
        padding: 2px 7px;
        gap: 5px;
        font-size: 10.5px;
      }
      #${BAR_ID}[data-tier="mini"] .agy-cap-label-ctx,
      #${BAR_ID}[data-tier="mini"] .agy-cap-detail-tok,
      #${BAR_ID}[data-tier="mini"] .agy-cap-detail-rate,
      #${BAR_ID}[data-tier="mini"] .agy-mini-track,
      #${BAR_ID}[data-tier="mini"] .agy-cap-seg-today {
        display: none;
      }
      /* micro 档（<230px）：极窄窗口仅保留核心百分比与展开箭头 */
      #${BAR_ID}[data-tier="micro"] {
        padding: 2px 6px;
        gap: 4px;
        font-size: 10.5px;
      }
      #${BAR_ID}[data-tier="micro"] .agy-cap-label-ctx,
      #${BAR_ID}[data-tier="micro"] .agy-cap-detail-tok,
      #${BAR_ID}[data-tier="micro"] .agy-cap-detail-rate,
      #${BAR_ID}[data-tier="micro"] .agy-cap-detail-reset,
      #${BAR_ID}[data-tier="micro"] .agy-mini-badge,
      #${BAR_ID}[data-tier="micro"] .agy-mini-track,
      #${BAR_ID}[data-tier="micro"] .agy-cap-seg-today {
        display: none;
      }
      #${POPOVER_ID} {
        position: fixed;
        z-index: 99999;
        width: 344px;
        max-width: calc(100vw - 24px);
        max-height: calc(100vh - 24px);
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 10px 12px;
        border-radius: 10px;
        background: var(--card, #1e1f22);
        color: var(--foreground, #e5e7eb);
        border: 1px solid var(--border, rgba(127, 127, 127, 0.3));
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.34);
        font-size: 12px;
        line-height: 1.4;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      #${POPOVER_ID}.hidden { display: none !important; }
      #${POPOVER_ID} .agy-pop-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 8px;
        font-weight: 600;
      }
      #${POPOVER_ID} .agy-pop-close {
        border: 0;
        background: transparent;
        color: inherit;
        cursor: pointer;
        opacity: 0.7;
        font-size: 15px;
        padding: 0 4px;
        flex-shrink: 0;
      }
      #${POPOVER_ID} .agy-pop-qrow {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 6px 0;
        border-top: 1px dashed var(--border, rgba(127, 127, 127, 0.22));
      }
      #${POPOVER_ID} .agy-pop-pills {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
      }
      #${POPOVER_ID} .agy-pop-pill {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 10px;
        padding: 1px 5px;
        border-radius: 4px;
        background: rgba(148, 163, 184, 0.14);
        opacity: 0.9;
      }
      #${POPOVER_ID} .agy-pop-barline {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      #${POPOVER_ID} .agy-pop-badge {
        width: 50px;
        flex-shrink: 0;
        text-align: center;
        font-size: 10px;
        font-weight: 600;
        padding: 1px 4px;
        border-radius: 4px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #${POPOVER_ID} .agy-pop-badge.indigo { background: rgba(99, 102, 241, 0.2); color: #818cf8; }
      #${POPOVER_ID} .agy-pop-badge.amber { background: rgba(245, 158, 11, 0.2); color: #fbbf24; }
      #${POPOVER_ID} .agy-pop-badge.emerald { background: rgba(16, 185, 129, 0.2); color: #34d399; }
      #${POPOVER_ID} .agy-pop-badge.purple { background: rgba(168, 85, 247, 0.2); color: #c084fc; }
      #${POPOVER_ID} .agy-pop-track {
        position: relative;
        flex: 1;
        min-width: 24px;
        height: 6px;
        border-radius: 999px;
        background: rgba(148, 163, 184, 0.22);
      }
      #${POPOVER_ID} .agy-pop-fill {
        height: 100%;
        border-radius: 999px;
        background: #22c55e;
      }
      #${POPOVER_ID} .agy-pop-fill.warn { background: #f59e0b; }
      #${POPOVER_ID} .agy-pop-fill.crit { background: #ef4444; }
      #${POPOVER_ID} .agy-pop-fill.info { background: #6366f1; }
      #${POPOVER_ID} .agy-pop-tick {
        position: absolute;
        top: -2px;
        bottom: -2px;
        width: 2px;
        margin-left: -1px;
        background: var(--foreground, #fff);
        opacity: 0.78;
      }
      #${POPOVER_ID} .agy-pop-pct {
        width: 38px;
        flex-shrink: 0;
        text-align: right;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 10.5px;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #${POPOVER_ID} .agy-pop-reset {
        width: 54px;
        flex-shrink: 0;
        text-align: right;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 10px;
        opacity: 0.75;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #${POPOVER_ID} .agy-pop-foot {
        margin-top: 6px;
        padding-top: 5px;
        border-top: 1px solid var(--border, rgba(127, 127, 127, 0.2));
        font-size: 10.5px;
        opacity: 0.72;
        overflow-wrap: anywhere;
      }
      @media (max-width: 380px) {
        #${POPOVER_ID} {
          padding: 8px 10px;
          font-size: 11.5px;
        }
        #${POPOVER_ID} .agy-pop-barline {
          gap: 4px;
        }
        #${POPOVER_ID} .agy-pop-badge {
          width: 44px;
          font-size: 9.5px;
        }
        #${POPOVER_ID} .agy-pop-pct {
          width: 34px;
          font-size: 10px;
        }
        #${POPOVER_ID} .agy-pop-reset {
          width: 46px;
          font-size: 9.5px;
        }
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function findComposerAnchor() {
    // 主窗口锚点仍在 DOM 且可见时直接 O(1) 复用，避免每次 DOM 变更全页 querySelectorAll 与样式/布局回流
    if (
      lockedAnchor &&
      !lockedAnchor.isSecondary &&
      lockedAnchor.input &&
      lockedAnchor.container &&
      lockedAnchor.input.isConnected !== false &&
      lockedAnchor.container.isConnected !== false &&
      isElementVisible(lockedAnchor.input) &&
      isElementVisible(lockedAnchor.container)
    ) {
      return lockedAnchor;
    }

    const winH = Number(window.innerHeight) || 800;
    const maxContainerH = Math.max(460, winH * 0.55);

    const inputs = Array.from(
      document.querySelectorAll('textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"]'),
    ).filter((el) => {
      if (isOwnElement(el) || !isElementVisible(el)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width >= 100 && rect.height >= 16 && rect.bottom > winH * 0.25;
    });

    if (!inputs.length) {
      lockedAnchor = null;
      return null;
    }

    const containsOtherInput = (el, selfInput) =>
      inputs.some((other) => other !== selfInput && typeof el.contains === 'function' && el.contains(other));

    const candidates = [];
    for (const input of inputs) {
      let cur = input.parentElement;
      for (let depth = 0; depth < 8 && cur && cur !== document.body; depth += 1) {
        // 硬边界 1：遇包含多个输入框的公共祖先立即止步，防止 /btw 跨容器抢占主窗口模型按钮
        if (containsOtherInput(cur, input)) break;
        const curRect = cur.getBoundingClientRect();
        // 硬边界 2：遇过高的外层滚动区立即止步，防止误命中历史消息中的按钮
        if (curRect.height > maxContainerH) break;

        const modelBtn = findModelButtonIn(cur);
        if (modelBtn) {
          let container = cur;
          // 若直接容器为单行水平 flex，则在不越界前提下微抬一层，避免胶囊被挤到按钮旁
          if (
            isHorizontalFlex(cur) &&
            cur.parentElement &&
            cur.parentElement !== document.body &&
            !containsOtherInput(cur.parentElement, input)
          ) {
            const pRect = cur.parentElement.getBoundingClientRect();
            if (pRect.height <= maxContainerH) {
              container = cur.parentElement;
            }
          }
          candidates.push({
            input,
            container,
            containerRect: container.getBoundingClientRect(),
            inputRect: input.getBoundingClientRect(),
            isSecondary: isSecondaryContainer(input, container),
          });
          break;
        }
        cur = cur.parentElement;
      }
    }

    if (!candidates.length) {
      lockedAnchor = null;
      return null;
    }

    // 粘性锚点锁：当前挂载窗口仍在 DOM 且有效可见时不再切走，彻底消除双窗口往复横跳
    if (
      lockedAnchor &&
      lockedAnchor.input &&
      lockedAnchor.container &&
      lockedAnchor.input.isConnected !== false &&
      lockedAnchor.container.isConnected !== false &&
      isElementVisible(lockedAnchor.input) &&
      isElementVisible(lockedAnchor.container)
    ) {
      const matched = candidates.find(
        (c) => c.input === lockedAnchor.input || c.container === lockedAnchor.container,
      );
      const hasBetterPrimary = lockedAnchor.isSecondary && candidates.some((c) => !c.isSecondary);
      if (matched && !hasBetterPrimary) {
        if (matched.container === lockedAnchor.container) {
          lockedAnchor = { ...matched, container: lockedAnchor.container };
        } else {
          lockedAnchor = matched;
        }
        return lockedAnchor;
      }
    }

    // 无可用粘性锁或由次级升级为主窗口时，按稳定确定性规则挑选唯一胜出者
    candidates.sort((a, b) => {
      if (a.isSecondary !== b.isSecondary) return a.isSecondary ? 1 : -1;

      const bottomDiff = b.containerRect.bottom - a.containerRect.bottom;
      if (Math.abs(bottomDiff) > 48) return bottomDiff;

      const widthDiff = b.containerRect.width - a.containerRect.width;
      if (Math.abs(widthDiff) > 48) return widthDiff;

      const leftDiff = a.containerRect.left - b.containerRect.left;
      if (Math.abs(leftDiff) > 24) return leftDiff;

      if (typeof a.input.compareDocumentPosition === 'function') {
        const pos = a.input.compareDocumentPosition(b.input);
        if (pos & 4) return -1;
        if (pos & 2) return 1;
      }
      return 0;
    });

    lockedAnchor = candidates[0];
    return lockedAnchor;
  }

  function pickPrimaryPool(data) {
    const pools = data?.current5h?.pools || [];
    if (!pools.length) return null;
    const modelStr = `${data?.context?.modelId || ''} ${data?.context?.modelLabel || ''}`.toLowerCase();
    if (modelStr.includes('claude')) {
      const c = pools.find((p) => p.poolId === 'claude');
      if (c) return c;
    }
    return pools.find((p) => p.poolId === 'gemini') || pools[0];
  }

  function renderPopRow({ badge, badgeCls, pills, barPct, barCls, tickPct, pctText, resetText }) {
    const w = Math.min(100, Math.max(0, Number(barPct || 0)));
    const tickHtml =
      tickPct != null && Number.isFinite(Number(tickPct))
        ? `<span class="agy-pop-tick" style="left:${Math.min(100, Math.max(0, Number(tickPct)))}%"></span>`
        : '';
    return `
      <div class="agy-pop-qrow">
        <div class="agy-pop-pills">
          ${pills.filter(Boolean).map((t) => `<span class="agy-pop-pill">${esc(t)}</span>`).join('')}
        </div>
        <div class="agy-pop-barline">
          <span class="agy-pop-badge ${badgeCls}">${esc(badge)}</span>
          <div class="agy-pop-track">
            <div class="agy-pop-fill ${barCls || ''}" style="width:${w}%"></div>
            ${tickHtml}
          </div>
          <span class="agy-pop-pct">${esc(pctText)}</span>
          <span class="agy-pop-reset">${esc(resetText)}</span>
        </div>
      </div>`;
  }

  function positionPopover(barArg, popArg) {
    const bar = barArg || document.getElementById(BAR_ID);
    const pop = popArg || document.getElementById(POPOVER_ID);
    if (!bar || !pop) return;
    const rect = bar.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const winW = Number(window.innerWidth) || 800;
    const winH = Number(window.innerHeight) || 600;
    const maxLeft = Math.max(12, winW - popRect.width - 12);
    const left = Math.max(12, Math.min(maxLeft, rect.left));

    let top = rect.top - popRect.height - 8;
    if (top < 12) {
      const belowTop = rect.bottom + 8;
      if (belowTop + popRect.height <= winH - 12) {
        top = belowTop;
      }
    }
    const maxTop = Math.max(12, winH - popRect.height - 12);
    top = Math.max(12, Math.min(maxTop, top));

    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  function renderPopover() {
    let pop = document.getElementById(POPOVER_ID);
    if (!pop) {
      pop = document.createElement('div');
      pop.id = POPOVER_ID;
      pop.className = 'hidden';
      document.body.appendChild(pop);
    }
    if (!popoverOpen || !latestData) {
      pop.classList.add('hidden');
      return;
    }

    const bar = document.getElementById(BAR_ID);
    if (!bar) {
      pop.classList.add('hidden');
      return;
    }

    const ctx = latestData.context;
    const pools = latestData.current5h?.pools || [];
    const wk = latestData.weekly || {};
    const td = latestData.today || {};
    const staleTag = latestData.stale ? ' · 离线快照' : '';

    const rows = [];
    if (ctx && typeof ctx.usedPct === 'number') {
      rows.push(
        renderPopRow({
          badge: '上下文',
          badgeCls: 'indigo',
          pills: [
            `${fmtTok(ctx.activeUsedTokens)}/${fmtTok(ctx.effectiveCeiling)}`,
            ctx.modelLabel || ctx.modelId || '',
            ctx.cacheHitRate != null ? `缓存 ${ctx.cacheHitRate}%` : '',
          ],
          barPct: ctx.usedPct,
          barCls: ctx.level === 'crit' ? 'crit' : ctx.level === 'warn' ? 'warn' : '',
          tickPct: null,
          pctText: `${Math.round(ctx.usedPct)}%`,
          resetText: '当前会话',
        }),
      );
    }

    for (const p of pools) {
      const usedPct = p.usedPct != null ? p.usedPct : 0;
      const isCld = p.poolId === 'claude';
      const winTag = p.windowType === '7d' ? '7d' : '5h';
      const tone = toneCls(usedPct);
      rows.push(
        renderPopRow({
          badge: isCld ? `${winTag} Cld` : p.poolId === 'gemini' ? `${winTag} Gem` : `${winTag} 其他`,
          badgeCls: isCld ? 'amber' : 'indigo',
          pills: [
            `${fmtReq(p.windowTurns || 0)} req`,
            `${fmtTok(p.windowTokens || 0)} tok`,
            p.tokensPer1Pct ? `1%≈${fmtTok(p.tokensPer1Pct)}` : '',
            p.projectedRemainingTokens ? `余≈${fmtTok(p.projectedRemainingTokens)}` : '',
            !p.tokensPer1Pct && p.estimatedFullTokens ? `估满 ≈${fmtTok(p.estimatedFullTokens)}` : '',
          ],
          barPct: usedPct,
          barCls: tone === 'ok' ? '' : tone,
          tickPct: p.windowElapsedPct,
          pctText: p.usedPct != null ? `${Math.round(usedPct)}%` : '-',
          resetText: fmtReset(p.resetInSec, p.resetStatus),
        }),
      );
    }

    const cyclesText = Object.entries(wk.consumedCycles || {})
      .map(([k, v]) => `${k === 'claude' ? 'Cld' : 'Gem'}≈${v}轮`)
      .join('/');
    const wkBarPct =
      wk.avgDailyTokens > 0
        ? Math.min(100, Math.round(((wk.totalTokens || 0) / (wk.avgDailyTokens * 7)) * 100))
        : wk.windowElapsedPct || 0;
    rows.push(
      renderPopRow({
        badge: wk.mode === 'rolling7d' ? '近7天' : '本周',
        badgeCls: 'emerald',
        pills: [
          `${fmtReq(wk.turns || 0)} req`,
          `${fmtTok(wk.totalTokens || 0)} tok`,
          wk.avgDailyTokens > 0 ? `日均 ${fmtTok(wk.avgDailyTokens)}` : '',
          cyclesText ? `采样 ${cyclesText}` : '',
        ],
        barPct: wkBarPct,
        barCls: 'info',
        tickPct: wk.windowElapsedPct,
        pctText: `${wk.activeDays || 0}天`,
        resetText: `${wk.startDate ? wk.startDate.slice(5) : ''}~`,
      }),
    );

    const vsAvg = td.todayVsAvgPct;
    const vsTxt = vsAvg == null ? '-' : `${vsAvg >= 0 ? '+' : ''}${vsAvg}%`;
    const tdBase = Math.max(td.totalTokens || 0, (td.avgDailyTokens || 0) * 1.5, 1);
    const tdBarPct = Math.min(100, Math.round(((td.totalTokens || 0) / tdBase) * 100));
    const tdTickPct = td.avgDailyTokens > 0 ? Math.min(100, Math.round((td.avgDailyTokens / tdBase) * 100)) : null;
    rows.push(
      renderPopRow({
        badge: '今日',
        badgeCls: 'purple',
        pills: [
          `${fmtReq(td.turns || 0)} req`,
          `${fmtTok(td.totalTokens || 0)} tok`,
          td.cacheHitRate != null ? `缓存 ${td.cacheHitRate}%` : '',
        ],
        barPct: tdBarPct,
        barCls: vsAvg != null && vsAvg >= 50 ? 'warn' : '',
        tickPct: tdTickPct,
        pctText: vsTxt,
        resetText: 'vs 日均',
      }),
    );

    const topProj = latestData.topProject;
    const topProjHtml = topProj
      ? `<div class="agy-pop-foot">今日 Top 项目：<b>${esc(topProj.projectName)}</b> · ${fmtTok(topProj.totalTokens)} (${topProj.sharePct}%)${topProj.estimatedQuotaPct != null ? ` · ≈${topProj.estimatedQuotaPct}% 额度` : ''}</div>`
      : '';

    pop.innerHTML = `
      <div class="agy-pop-head">
        <span>额度与用量对照${esc(staleTag)}</span>
        <button type="button" class="agy-pop-close" aria-label="关闭">×</button>
      </div>
      ${rows.join('')}
      ${topProjHtml}
      <div class="agy-pop-foot">竖标 = 时间/日均基准 · 右侧辅助栏 Context Manager 查看项目排行与额度比对</div>
    `;

    pop.querySelector('.agy-pop-close')?.addEventListener('click', (e) => {
      e.stopPropagation();
      popoverOpen = false;
      renderPopover();
    });

    pop.classList.remove('hidden');
    positionPopover(bar, pop);
  }

  function renderBar() {
    ensureStyles();
    const anchor = findComposerAnchor();
    const existing = document.getElementById(BAR_ID);

    if (!anchor) {
      disconnectResizeObserver();
      if (existing) existing.remove();
      lastBarHtml = '';
      popoverOpen = false;
      renderPopover();
      return;
    }

    let bar = existing;
    if (!bar) {
      lastBarHtml = '';
      bar = document.createElement('div');
      bar.id = BAR_ID;
      bar.setAttribute('role', 'button');
      bar.setAttribute('tabindex', '0');
      bar.title = '点击展开 sub2api 风格 5h / 周 / 今日额度与用量对照';
      bar.addEventListener('click', (e) => {
        e.stopPropagation();
        popoverOpen = !popoverOpen;
        renderPopover();
      });
    }

    if (bar.parentElement !== anchor.container) {
      anchor.container.appendChild(bar);
    }

    observeContainerResize(anchor.container);
    applyBarTier(bar, anchor.container);

    let nextHtml;
    if (!latestData) {
      nextHtml = '<span class="agy-cap-dot stale"></span><span class="agy-cap-seg">Context Capsule 连接中…</span>';
    } else {
      const ctx = latestData.context;
      const pool = pickPrimaryPool(latestData);
      const td = latestData.today || {};
      const dotCls = latestData.stale ? 'stale' : ctx?.level === 'crit' ? 'crit' : ctx?.level === 'warn' ? 'warn' : '';

      const segments = [];
      if (ctx && typeof ctx.usedPct === 'number') {
        segments.push(
          `<span class="agy-cap-seg agy-cap-seg-ctx"><span class="agy-cap-label-ctx">上下文 </span><b class="agy-cap-strong">${Math.round(ctx.usedPct)}%</b></span>`,
        );
      }
      if (pool) {
        const usedPct = pool.usedPct != null ? pool.usedPct : 0;
        const tone = toneCls(usedPct);
        const isCld = pool.poolId === 'claude';
        const winTag = pool.windowType === '7d' ? '7d' : '5h';
        const badge = isCld ? `${winTag} Cld` : pool.poolId === 'gemini' ? `${winTag} Gem` : winTag;
        const tickHtml =
          pool.windowElapsedPct != null
            ? `<span class="agy-mini-tick" style="left:${Math.min(100, Math.max(0, pool.windowElapsedPct))}%"></span>`
            : '';
        const rateDetail = pool.tokensPer1Pct
          ? `<span class="agy-cap-detail-rate"> · 1%≈${fmtTok(pool.tokensPer1Pct)}</span>`
          : '';
        segments.push(
          `<span class="agy-cap-seg agy-cap-seg-pool">` +
            `<span class="agy-mini-badge${isCld ? ' amber' : ''}">${esc(badge)}</span>` +
            `<span class="agy-mini-track"><span class="agy-mini-fill ${tone === 'ok' ? '' : tone}" style="width:${Math.min(100, Math.max(0, usedPct))}%"></span>${tickHtml}</span>` +
            `<b class="agy-cap-strong">${Math.round(usedPct)}%</b>` +
            `<span class="agy-cap-detail-tok"> · ${fmtTok(pool.windowTokens)}</span>` +
            `${rateDetail}` +
            `<span class="agy-cap-detail-reset"> · ${esc(fmtReset(pool.resetInSec, pool.resetStatus))}</span>` +
          `</span>`,
        );
      } else if (latestData.current5h) {
        segments.push(
          `<span class="agy-cap-seg agy-cap-seg-pool">近5h <b class="agy-cap-strong">${fmtTok(latestData.current5h.globalTokens)}</b></span>`,
        );
      }
      segments.push(
        `<span class="agy-cap-seg agy-cap-seg-today">今日 <b class="agy-cap-strong">${fmtTok(td.totalTokens)}</b></span>`,
      );

      nextHtml = `<span class="agy-cap-dot ${dotCls}"></span>${segments.join('')}<span class="agy-cap-caret">${popoverOpen ? '▴' : '▾'}</span>`;
    }

    if (nextHtml !== lastBarHtml) {
      bar.innerHTML = nextHtml;
      lastBarHtml = nextHtml;
    }

    if (popoverOpen) renderPopover();
  }

  async function fetchSummary() {
    if (document.hidden) return;
    const convId = extractConversationId();
    lastConvId = convId;
    try {
      const res = await ipcRenderer.invoke('agy-context-capsule:get', { conversationId: convId });
      if (res && typeof res === 'object' && !res.error) {
        latestData = res;
      }
    } catch (_) {
      // 主进程 IPC 未就绪时静默等待下次轮询
    }
    renderBar();
  }

  function scheduleMount() {
    if (mountTimer) return;
    mountTimer = setTimeout(() => {
      mountTimer = null;
      const convId = extractConversationId();
      if (convId && convId !== lastConvId) {
        fetchSummary();
      } else {
        renderBar();
      }
    }, 250);
  }

  function start() {
    renderBar();
    fetchSummary();

    const observer = new MutationObserver((records) => {
      // 忽略胶囊与浮层自身引起的 DOM 变化，阻断自激重排环路
      if (Array.isArray(records) && records.length > 0 && records.every((r) => isSelfMutationRecord(r))) {
        return;
      }
      scheduleMount();
    });
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }

    window.addEventListener('resize', () => {
      const bar = document.getElementById(BAR_ID);
      if (bar && observedContainer) {
        applyBarTier(bar, observedContainer);
      } else {
        renderBar();
      }
      if (popoverOpen) positionPopover();
    });

    document.addEventListener('click', (e) => {
      if (!popoverOpen) return;
      const bar = document.getElementById(BAR_ID);
      const pop = document.getElementById(POPOVER_ID);
      if (bar?.contains(e.target) || pop?.contains(e.target)) return;
      popoverOpen = false;
      renderPopover();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && popoverOpen) {
        popoverOpen = false;
        renderPopover();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) fetchSummary();
    });

    try {
      const origPush = history.pushState;
      history.pushState = function () {
        const r = origPush.apply(this, arguments);
        scheduleMount();
        return r;
      };
      const origReplace = history.replaceState;
      history.replaceState = function () {
        const r = origReplace.apply(this, arguments);
        scheduleMount();
        return r;
      };
      window.addEventListener('popstate', scheduleMount);
    } catch (_) {}

    pollTimer = setInterval(fetchSummary, POLL_MS);
  }

  // 仅在测试环境中由调用方显式挂载钩子，生产环境不暴露任何全局变量
  if (typeof window.__AGY_CAPSULE_TEST_HOOK__ === 'function') {
    window.__AGY_CAPSULE_TEST_HOOK__({
      BAR_ID,
      POPOVER_ID,
      STYLE_ID,
      findComposerAnchor,
      renderBar,
      renderPopover,
      positionPopover,
      computeWidthTier,
      isSelfMutationRecord,
      setLatestData(data) {
        latestData = data;
      },
      setPopoverOpen(open) {
        popoverOpen = Boolean(open);
      },
      getState() {
        return {
          lockedAnchor,
          lastBarHtml,
          observedContainer,
          currentTier,
          popoverOpen,
        };
      },
      resetState() {
        lockedAnchor = null;
        lastBarHtml = '';
        popoverOpen = false;
        currentTier = 'full';
        disconnectResizeObserver();
      },
    });
  } else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
