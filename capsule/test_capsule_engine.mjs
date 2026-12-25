/**
 * 对话框胶囊渲染器（capsule_engine.js）离线行为单元测试。
 *
 * 使用轻量内存 DOM 在 vm 沙箱内运行真实 capsule_engine.js，验证：
 * 1. /btw 等双窗口并排场景下，挂载胶囊顶高输入框后不会发生反复横跳；
 * 2. 无模型按钮的 /btw 不跨公共父容器抢占主窗口模型按钮；
 * 3. 初始已有 /btw 时确定性优先挂载主窗口；
 * 4. 胶囊/浮层自身 DOM 变更被 MutationObserver 过滤；
 * 5. 窄屏三档切换、样式安全属性、浮层视口钳制与主窗口失锚恢复；
 * 6. 重复渲染同数据时不重复改写 innerHTML。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_SRC = readFileSync(join(HERE, 'capsule_engine.js'), 'utf-8');

const SAMPLE_DATA = {
  context: { usedPct: 34.2, activeUsedTokens: 175000, effectiveCeiling: 512000, level: 'ok', modelLabel: 'Gemini 4 Neon', cacheHitRate: 92.4 },
  current5h: {
    globalTokens: 430000000,
    pools: [
      {
        poolId: 'gemini',
        poolLabel: 'Gemini 池',
        windowType: '5h',
        usedPct: 26.2,
        remainingPct: 73.8,
        resetInSec: 7200,
        resetStatus: 'active',
        windowElapsedPct: 58,
        windowTokens: 430000000,
        windowTurns: 1200,
        tokensPer1Pct: 12200000,
      },
    ],
  },
  weekly: { mode: 'natural', startDate: '2026-12-14', totalTokens: 1500000000, avgDailyTokens: 500000000, turns: 4200, activeDays: 3, windowElapsedPct: 42, consumedCycles: { gemini: 1.5 } },
  today: { totalTokens: 632200000, avgDailyTokens: 500000000, todayVsAvgPct: 26, turns: 2100, cacheHitRate: 95.1 },
};

class MockElement {
  constructor(tagName, { id = '', className = '', attrs = {}, textContent = '', rect = null, styleMap = {}, clientWidth = null } = {}) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.className = className;
    this._attrs = { ...attrs };
    this._textContent = textContent;
    this._innerHTML = '';
    this.innerHtmlWriteCount = 0;
    this.children = [];
    this.parentElement = null;
    this._rect = rect || { left: 0, top: 0, width: 400, height: 40, bottom: 40, right: 400 };
    this._clientWidth = clientWidth;
    this._computed = { display: 'block', visibility: 'visible', opacity: '1', position: 'static', zIndex: 'auto', flexDirection: 'column', flexWrap: 'nowrap', ...styleMap };
    this.style = {};
    this.dataset = {};
    this._listeners = new Map();
    this._docOrder = 0;
    this.classList = {
      add: (...cls) => {
        const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.add(c));
        this.className = Array.from(set).join(' ');
      },
      remove: (...cls) => {
        const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.delete(c));
        this.className = Array.from(set).join(' ');
      },
      contains: (c) => String(this.className || '').split(/\s+/).includes(c),
    };
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur._isRoot) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  get textContent() {
    if (this._textContent) return this._textContent;
    return this.children.map((c) => c.textContent).join(' ');
  }

  set textContent(v) {
    this._textContent = String(v ?? '');
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(v) {
    this._innerHTML = String(v ?? '');
    this.innerHtmlWriteCount += 1;
  }

  get clientWidth() {
    if (typeof this._clientWidth === 'function') return this._clientWidth();
    if (this._clientWidth != null) return this._clientWidth;
    return this.getBoundingClientRect().width;
  }

  getBoundingClientRect() {
    const r = typeof this._rect === 'function' ? this._rect(this) : this._rect;
    return {
      left: r.left ?? 0,
      top: r.top ?? (r.bottom != null && r.height != null ? r.bottom - r.height : 0),
      width: r.width ?? 0,
      height: r.height ?? 0,
      right: r.right ?? (r.left ?? 0) + (r.width ?? 0),
      bottom: r.bottom ?? (r.top ?? 0) + (r.height ?? 0),
    };
  }

  appendChild(child) {
    if (child.parentElement) {
      const idx = child.parentElement.children.indexOf(child);
      if (idx >= 0) child.parentElement.children.splice(idx, 1);
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
  }

  setAttribute(name, value) {
    this._attrs[name] = String(value);
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this._attrs, name);
  }

  addEventListener(evt, fn) {
    if (!this._listeners.has(evt)) this._listeners.set(evt, []);
    this._listeners.get(evt).push(fn);
  }

  matchesSingle(sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith('#')) return this.id === s.slice(1);
    if (s.startsWith('.')) return this.classList.contains(s.slice(1));
    if (s === 'textarea') return this.tagName === 'TEXTAREA';
    if (s === 'button') return this.tagName === 'BUTTON';
    if (s === '[contenteditable="true"][role="textbox"]') {
      return this.getAttribute('contenteditable') === 'true' && this.getAttribute('role') === 'textbox';
    }
    if (s === '[contenteditable="true"]') return this.getAttribute('contenteditable') === 'true';
    if (s === '[role="button"]') return this.getAttribute('role') === 'button';
    if (s === '[role="combobox"]') return this.getAttribute('role') === 'combobox';
    return false;
  }

  matches(selectorList) {
    return selectorList.split(',').some((s) => this.matchesSingle(s));
  }

  closest(selectorList) {
    let cur = this;
    while (cur) {
      if (cur.matches(selectorList)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selectorList) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches(selectorList)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selectorList) {
    return this.querySelectorAll(selectorList)[0] || null;
  }

  compareDocumentPosition(other) {
    if (this === other) return 0;
    return this._docOrder < other._docOrder ? 4 : 2;
  }
}

function createHarness({ innerWidth = 1280, innerHeight = 900 } = {}) {
  const html = new MockElement('html');
  html._isRoot = true;
  const head = new MockElement('head');
  const body = new MockElement('body', { rect: { left: 0, top: 0, width: innerWidth, height: innerHeight } });
  html.appendChild(head);
  html.appendChild(body);

  let nextOrder = 1;
  const assignOrder = (el) => {
    el._docOrder = nextOrder++;
    for (const c of el.children) assignOrder(c);
  };

  const findById = (node, id) => {
    if (node.id === id) return node;
    for (const ch of node.children) {
      const hit = findById(ch, id);
      if (hit) return hit;
    }
    return null;
  };

  const resizeObservers = [];
  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = new Set();
      resizeObservers.push(this);
    }
    observe(target) { this.targets.add(target); }
    disconnect() { this.targets.clear(); }
    trigger() { this.cb([]); }
  }

  class MockMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
  }

  let querySelectorAllCalls = 0;
  const document = {
    readyState: 'complete',
    hidden: false,
    documentElement: html,
    head,
    body,
    getElementById: (id) => findById(html, id),
    querySelectorAll: (sel) => {
      querySelectorAllCalls += 1;
      return html.querySelectorAll(sel);
    },
    createElement: (tag) => {
      const el = new MockElement(tag, { rect: { left: 20, top: 820, width: 320, height: 24 } });
      el._docOrder = nextOrder++;
      return el;
    },
    addEventListener: () => {},
  };

  let api = null;
  const windowListeners = new Map();
  const window = {
    innerWidth,
    innerHeight,
    ResizeObserver: MockResizeObserver,
    getComputedStyle: (el) => el._computed || {},
    addEventListener: (evt, fn) => {
      if (!windowListeners.has(evt)) windowListeners.set(evt, []);
      windowListeners.get(evt).push(fn);
    },
    __AGY_CAPSULE_TEST_HOOK__: (exposed) => {
      api = exposed;
    },
  };

  const ctx = vm.createContext({
    window,
    document,
    location: { pathname: '/', search: '', hash: '' },
    history: { pushState: () => {}, replaceState: () => {} },
    MutationObserver: MockMutationObserver,
    require: (name) => {
      if (name === 'electron') {
        return { ipcRenderer: { invoke: async () => SAMPLE_DATA } };
      }
      throw new Error(`unexpected require: ${name}`);
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  });

  vm.runInContext(ENGINE_SRC, ctx);
  assert.ok(api, '应通过测试钩子暴露内部接口');
  api.setLatestData(SAMPLE_DATA);

  return {
    api,
    window,
    document,
    body,
    head,
    resizeObservers,
    assignOrder,
    getQuerySelectorAllCalls: () => querySelectorAllCalls,
  };
}

function makeComposer({ id, left, width, bottom = 860, hasModelBtn = true, wrapperAttrs = {}, wrapperClass = '', inputWidth = null, isRowFlex = false }) {
  const outer = new MockElement('div', {
    id: `${id}-outer`,
    className: wrapperClass,
    attrs: wrapperAttrs,
    rect: { left, top: bottom - 120, width, height: 120, bottom },
  });
  const container = new MockElement('div', {
    id: `${id}-composer`,
    rect: () => ({ left, top: bottom - 110, width, height: 110, bottom }),
    clientWidth: () => width,
    styleMap: isRowFlex ? { display: 'flex', flexDirection: 'row', flexWrap: 'nowrap' } : { display: 'flex', flexDirection: 'column' },
  });
  // 真实模拟：一旦容器内挂载了胶囊条，该容器内的输入框会被向上顶高 30px
  const input = new MockElement('textarea', {
    id: `${id}-input`,
    rect: () => {
      const hasBar = container.children.some((c) => c.id === 'agy-context-capsule-bar') || outer.children.some((c) => c.id === 'agy-context-capsule-bar');
      const curBottom = hasBar ? bottom - 30 : bottom;
      const w = inputWidth ?? Math.max(100, width - 20);
      return { left: left + 10, top: curBottom - 44, width: w, height: 44, bottom: curBottom };
    },
  });
  container.appendChild(input);
  if (hasModelBtn) {
    const btn = new MockElement('button', {
      id: `${id}-model-btn`,
      textContent: 'Gemini 4 Neon',
      rect: { left: left + 10, top: bottom - 28, width: 120, height: 24, bottom: bottom - 4 },
    });
    container.appendChild(btn);
  }
  outer.appendChild(container);
  return { outer, container, input };
}

test('capsule_engine: /btw 双窗口并排挂载后顶高输入框，连续 10 轮零横跳', () => {
  const { api, body, assignOrder } = createHarness();
  const main = makeComposer({ id: 'main', left: 40, width: 560, bottom: 860, hasModelBtn: true });
  const btw = makeComposer({ id: 'btw', left: 640, width: 420, bottom: 860, hasModelBtn: true });
  body.appendChild(main.outer);
  body.appendChild(btw.outer);
  assignOrder(body);

  let parentChanges = 0;
  let lastParent = null;
  for (let i = 0; i < 10; i += 1) {
    api.renderBar();
    const bar = body.querySelectorAll('#agy-context-capsule-bar')[0];
    assert.ok(bar, `第 ${i + 1} 轮胶囊必须存在`);
    if (bar.parentElement !== lastParent) {
      parentChanges += 1;
      lastParent = bar.parentElement;
    }
    assert.equal(bar.parentElement, main.container, `第 ${i + 1} 轮应稳定锁定在主窗口容器内`);
  }
  assert.equal(parentChanges, 1, '全过程仅首次挂载 1 次，绝不发生双窗口横跳');
});

test('capsule_engine: 无模型按钮的 /btw 共享父容器时不跨容器抢占、不致主胶囊闪烁消失', () => {
  const { api, body, assignOrder } = createHarness();
  const sharedWorkspace = new MockElement('div', {
    id: 'shared-root',
    rect: { left: 0, top: 480, width: 1200, height: 400, bottom: 880 },
  });
  const main = makeComposer({ id: 'main', left: 40, width: 560, bottom: 860, hasModelBtn: true });
  // /btw 没有模型按钮，且 bottom 更靠下（870 > 860）
  const btw = makeComposer({ id: 'btw', left: 640, width: 380, bottom: 870, hasModelBtn: false });
  sharedWorkspace.appendChild(main.outer);
  sharedWorkspace.appendChild(btw.outer);
  body.appendChild(sharedWorkspace);
  assignOrder(body);

  for (let i = 0; i < 6; i += 1) {
    api.renderBar();
    const bar = body.querySelectorAll('#agy-context-capsule-bar')[0];
    assert.ok(bar, '胶囊不应消失');
    assert.equal(bar.parentElement, main.container, '胶囊必须留在主窗口容器内，不爬到共享外层');
  }
});

test('capsule_engine: 初始已同时打开 /btw（dialog/btw 类名）时确定性优先挂载主窗口', () => {
  const { api, body, assignOrder } = createHarness();
  // 即使 /btw 在 DOM 中顺序更靠前、底边略低，带有 dialog / btw 标记时仍应优先选主窗口
  const btw = makeComposer({
    id: 'btw',
    left: 660,
    width: 420,
    bottom: 875,
    hasModelBtn: true,
    wrapperAttrs: { role: 'dialog', 'aria-modal': 'true' },
    wrapperClass: 'btw-panel',
  });
  const main = makeComposer({ id: 'main', left: 40, width: 560, bottom: 860, hasModelBtn: true });
  body.appendChild(btw.outer);
  body.appendChild(main.outer);
  assignOrder(body);

  api.renderBar();
  const bar = body.querySelectorAll('#agy-context-capsule-bar')[0];
  assert.ok(bar);
  assert.equal(bar.parentElement, main.container);
});

test('capsule_engine: 自变更记录被准确过滤，避免触发自激 remount', () => {
  const { api, body, document, assignOrder } = createHarness();
  const main = makeComposer({ id: 'main', left: 40, width: 560, bottom: 860, hasModelBtn: true });
  body.appendChild(main.outer);
  assignOrder(body);
  api.renderBar();

  const bar = document.getElementById(api.BAR_ID);
  const innerSpan = new MockElement('span');
  bar.appendChild(innerSpan);

  assert.equal(api.isSelfMutationRecord({ type: 'childList', target: bar, addedNodes: [innerSpan], removedNodes: [] }), true);
  assert.equal(api.isSelfMutationRecord({ type: 'childList', target: main.container, addedNodes: [bar], removedNodes: [] }), true);
  assert.equal(api.isSelfMutationRecord({ type: 'childList', target: main.container, addedNodes: [new MockElement('div')], removedNodes: [] }), false);
});

test('capsule_engine: 窄屏 110px 输入框仍挂载、三档宽度切换、样式安全与主窗口卸载后恢复', () => {
  const { api, body, document, head, window, resizeObservers, assignOrder } = createHarness({ innerWidth: 320, innerHeight: 480 });
  let curWidth = 520;
  const main = makeComposer({ id: 'main', left: 10, width: 520, bottom: 450, inputWidth: 110, hasModelBtn: true });
  main.container._clientWidth = () => curWidth;
  body.appendChild(main.outer);
  assignOrder(body);

  api.renderBar();
  const bar = document.getElementById(api.BAR_ID);
  const styleEl = document.getElementById(api.STYLE_ID);
  assert.ok(bar, '110px 窄输入框应保持挂载');
  assert.ok(styleEl, '应注入样式表');
  assert.match(styleEl.textContent, /box-sizing:\s*border-box/);
  assert.match(styleEl.textContent, /border-radius:\s*10px/);
  assert.match(styleEl.textContent, /flex-wrap:\s*nowrap/);
  assert.doesNotMatch(styleEl.textContent, /#agy-context-capsule-bar\s*\{[^}]*border-radius:\s*999px/);
  assert.doesNotMatch(bar.innerHTML, /agy-cap-sep/, '不应再生成独立竖线分隔节点');

  // full -> compact -> mini -> micro 四档校验
  assert.equal(bar.dataset.tier, 'full');
  curWidth = 420;
  resizeObservers.forEach((ro) => ro.trigger());
  assert.equal(bar.dataset.tier, 'compact');
  curWidth = 300;
  resizeObservers.forEach((ro) => ro.trigger());
  assert.equal(bar.dataset.tier, 'mini');
  curWidth = 200;
  resizeObservers.forEach((ro) => ro.trigger());
  assert.equal(bar.dataset.tier, 'micro');

  // 重复渲染同数据不重复覆写 innerHTML
  const writesBefore = bar.innerHtmlWriteCount;
  api.renderBar();
  assert.equal(bar.innerHtmlWriteCount, writesBefore, '相同渲染结果不应重复改写 innerHTML');

  // 浮层在窄/矮视口内应被钳制不越界
  bar._rect = { left: 260, top: 60, width: 120, height: 24, bottom: 84 };
  api.setPopoverOpen(true);
  api.renderPopover();
  const pop = document.getElementById(api.POPOVER_ID);
  assert.ok(pop);
  pop._rect = { left: 0, top: 0, width: 296, height: 280 };
  api.positionPopover(bar, pop);
  assert.ok(parseFloat(pop.style.left) >= 12);
  assert.ok(parseFloat(pop.style.left) + 296 <= window.innerWidth - 12 + 1);
  assert.ok(parseFloat(pop.style.top) >= 12);
  assert.ok(parseFloat(pop.style.top) + 280 <= window.innerHeight - 12 + 1);

  // 原主窗口卸载（切换会话视图）后应释放锁并自动重挂到新主窗口，且新 bar 正常写入内容
  api.setPopoverOpen(false);
  api.renderBar();
  main.outer.remove();
  const nextMain = makeComposer({ id: 'next-main', left: 10, width: 300, bottom: 450, inputWidth: 160, hasModelBtn: true });
  body.appendChild(nextMain.outer);
  assignOrder(body);
  api.renderBar();
  const nextBar = document.getElementById(api.BAR_ID);
  assert.ok(nextBar, '原主窗口卸载后应在新主窗口重建胶囊');
  assert.equal(nextBar.parentElement, nextMain.container);
  assert.ok(nextBar.innerHTML.includes('34%'), '重建后的胶囊必须重新写入 innerHTML');
  assert.equal(head.children.includes(styleEl), true);
});

test('capsule_engine: z-10 浮层识别为次级窗口，且 flex-wrap:wrap 水平容器自动抬升挂载', () => {
  const { api, body, document, assignOrder } = createHarness({ innerWidth: 1280, innerHeight: 900 });
  const floatingBtw = makeComposer({ id: 'float-btw', left: 720, width: 360, bottom: 870, hasModelBtn: true });
  floatingBtw.outer._computed = { ...floatingBtw.outer._computed, position: 'fixed', zIndex: '10' };

  const mainRow = makeComposer({ id: 'main-row', left: 40, width: 560, bottom: 860, hasModelBtn: true, isRowFlex: true });
  mainRow.container._computed.flexWrap = 'wrap';

  body.appendChild(floatingBtw.outer);
  body.appendChild(mainRow.outer);
  assignOrder(body);

  api.renderBar();
  const bar = document.getElementById(api.BAR_ID);
  assert.ok(bar);
  assert.equal(bar.parentElement, mainRow.outer, '主窗口应击败 z-10 浮层，且水平 flex-wrap 行应抬升到纵向父容器');
});

test('capsule_engine: 主窗口锁定时前置 O(1) 短路零全页扫描，隐藏后自动重新扫描恢复', () => {
  const { api, body, document, assignOrder, getQuerySelectorAllCalls } = createHarness();
  const main = makeComposer({ id: 'main-fast', left: 40, width: 560, bottom: 860, hasModelBtn: true });
  body.appendChild(main.outer);
  assignOrder(body);

  api.renderBar();
  const bar = document.getElementById(api.BAR_ID);
  assert.ok(bar);
  assert.equal(bar.parentElement, main.container);

  // 主窗口锁定后连续 5 次 renderBar()，document.querySelectorAll 增量必须为 0
  const before = getQuerySelectorAllCalls();
  for (let i = 0; i < 5; i += 1) {
    api.renderBar();
  }
  assert.equal(getQuerySelectorAllCalls(), before, '主窗口锁定且可见时不应重复触发 document.querySelectorAll');

  // 将原主窗口设为 display:none 并新增可见备用窗口，应自动失锚并重挂到新窗口
  main.container._computed.display = 'none';
  main.input._computed.display = 'none';
  const next = makeComposer({ id: 'next-fast', left: 40, width: 560, bottom: 860, hasModelBtn: true });
  body.appendChild(next.outer);
  assignOrder(body);

  api.renderBar();
  assert.ok(getQuerySelectorAllCalls() > before, '原主窗口隐藏后应重新触发扫描');
  const movedBar = document.getElementById(api.BAR_ID);
  assert.ok(movedBar);
  assert.equal(movedBar.parentElement, next.container);
});
