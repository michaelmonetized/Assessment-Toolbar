#!/usr/bin/env node
/**
 * Fast, zero-dependency static + behavioral verification suite for Assessment-Toolbar.
 * Runs manifest validation, syntax/CSS checks, and 10 behavioral tests executing the real
 * content.js in an isolated VM DOM harness — typically <60ms (vs ~3s per Chromium launch).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const t0 = performance.now();

const passed = [];
const failed = [];

function check(name, fn) {
  try {
    fn();
    passed.push(name);
  } catch (err) {
    failed.push({ name, err });
  }
}

const manifestPath = path.join(ROOT, 'manifest.json');
const contentJsPath = path.join(ROOT, 'content.js');
const contentCssPath = path.join(ROOT, 'content.css');

const manifestRaw = fs.readFileSync(manifestPath, 'utf8');
const contentJs = fs.readFileSync(contentJsPath, 'utf8');
const contentCss = fs.readFileSync(contentCssPath, 'utf8');

// ---------------------------------------------------------------------------
// 1. Static & Manifest checks
// ---------------------------------------------------------------------------
let manifest;
check('manifest.json parses as valid MV3 manifest', () => {
  manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.manifest_version, 3);
  assert.equal(typeof manifest.name, 'string');
  assert.ok(manifest.name.length > 0);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts.length > 0);
});

check('all manifest-referenced icons, scripts, styles, and WAR files exist', () => {
  const refs = new Set();
  for (const iconPath of Object.values(manifest.icons || {})) {
    refs.add(iconPath);
  }
  for (const cs of manifest.content_scripts || []) {
    for (const f of cs.js || []) refs.add(f);
    for (const f of cs.css || []) refs.add(f);
  }
  for (const war of manifest.web_accessible_resources || []) {
    for (const f of war.resources || []) refs.add(f);
  }
  assert.ok(refs.size > 0, 'Expected at least one referenced file in manifest.json');
  for (const rel of refs) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `Missing file referenced by manifest.json: ${rel}`);
    assert.ok(fs.statSync(abs).size > 0, `Empty file referenced by manifest.json: ${rel}`);
  }
});

const compiledContentJs = new vm.Script(contentJs, { filename: 'content.js' });

check('content.js parses cleanly and satisfies static safety/perf invariants', () => {
  assert.ok(compiledContentJs instanceof vm.Script);
  assert.doesNotMatch(contentJs, /\beval\s*\(/, 'Avoid eval() in content script');
  assert.doesNotMatch(contentJs, /document\.write\s*\(/, 'Avoid document.write()');
  assert.doesNotMatch(
    contentJs,
    /<img\b[^>]*src=["']https?:\/\//i,
    'Do not hotlink external <img> assets in toolbar markup'
  );
});

check('content.css has balanced braces, required selectors, and no transition: all', () => {
  let depth = 0;
  for (let i = 0; i < contentCss.length; i++) {
    const ch = contentCss[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      assert.ok(depth >= 0, 'Unbalanced closing brace in content.css');
    }
  }
  assert.equal(depth, 0, 'Unclosed brace in content.css');
  assert.doesNotMatch(
    contentCss,
    /transition(?:-property)?\s*:\s*all\b/i,
    'Do not regress to transition: all in content.css'
  );
  assert.doesNotMatch(
    contentCss,
    /url\(\s*['"]?https?:\/\//i,
    'Do not reference external URLs in content.css'
  );
  for (const sel of [
    'body.marketing-assessments-bar-enabled',
    '.marketing-assessments-bar-container',
    '.marketing-assessments-bar-hidden',
    '.marketing-assessments-bar-toggle',
    '.assessment-image-missing-alt',
  ]) {
    assert.ok(contentCss.includes(sel), `Expected selector ${sel} in content.css`);
  }
});

// ---------------------------------------------------------------------------
// 2. Lightweight DOM harness for executing real content.js in-process
// ---------------------------------------------------------------------------
class MockClassList {
  constructor(initial = []) {
    this._set = new Set(initial);
  }
  add(...names) {
    for (const n of names) this._set.add(n);
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
  }
  toggle(name) {
    if (this._set.has(name)) {
      this._set.delete(name);
      return false;
    }
    this._set.add(name);
    return true;
  }
  contains(name) {
    return this._set.has(name);
  }
}

class MockElement {
  constructor(tagName, opts = {}) {
    this.tagName = tagName.toUpperCase();
    this.localName = tagName.toLowerCase();
    this.namespaceURI = opts.namespaceURI || 'http://www.w3.org/1999/xhtml';
    this.id = opts.id || '';
    this.classList = new MockClassList(opts.classes || []);
    this.attributes = new Map(Object.entries(opts.attrs || {}));
    this.style = { marginBlockStart: '', ...(opts.style || {}) };
    this._computed = {
      position: 'static',
      top: 'auto',
      insetBlockStart: 'auto',
      ...(opts.computed || {}),
    };
    this.children = [];
    this.parentNode = null;
    this.nextElementSibling = null;
    this.textContent = opts.textContent || '';
    this.rawHTML = '';
    this._listeners = new Map();
    if (opts.children) {
      for (const c of opts.children) this.appendChild(c);
    }
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  hasAttribute(name) {
    return this.attributes.has(name);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  dispatchEvent(event) {
    const fns = this._listeners.get(event.type) || [];
    for (const fn of fns) fn(event);
    return true;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  closest(selector) {
    const tag = selector.toUpperCase();
    let cur = this;
    while (cur) {
      if (cur.tagName === tag) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  matchesSelector(sel) {
    const s = sel.trim();
    if (s === '[style*="fixed" i]') {
      const st = this.getAttribute('style') || '';
      return st.toLowerCase().includes('fixed');
    }
    if (s.startsWith('.')) return this.classList.contains(s.slice(1));
    if (s.startsWith('#')) return this.id === s.slice(1);
    return this.tagName === s.toUpperCase();
  }
  _walk(out = []) {
    for (const c of this.children) {
      out.push(c);
      c._walk(out);
    }
    return out;
  }
  getElementsByTagName(tag) {
    const all = this._walk();
    if (tag === '*') return all;
    const upper = tag.toUpperCase();
    return all.filter((el) => el.tagName === upper);
  }
  querySelectorAll(selector) {
    const parts = selector.split(',').map((p) => p.trim()).filter(Boolean);
    return this._walk().filter((el) => parts.some((p) => el.matchesSelector(p)));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function parseBarMarkup(html) {
  const container = new MockElement('div', {
    id: 'marketing-assessments-bar-container',
    classes: ['marketing-assessments-bar-container'],
  });
  container.rawHTML = html;

  // Parse <a ...>...</a> and <button ...>...</button> elements for behavioral assertions
  const bar = new MockElement('div', { classes: ['marketing-assessments-bar'] });
  container.appendChild(bar);

  const linkRe = /<a\s+href="([^"]*)"[^>]*title="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of html.matchAll(linkRe)) {
    bar.appendChild(
      new MockElement('a', {
        attrs: { href: m[1], title: m[2] },
        textContent: m[3],
      })
    );
  }
  const btnRe = /<button\s+class="([^"]*)"(?:[^>]*title="([^"]*)")?[^>]*>([\s\S]*?)<\/button>/g;
  for (const m of html.matchAll(btnRe)) {
    const btn = new MockElement('button', {
      classes: m[1].split(/\s+/).filter(Boolean),
      attrs: m[2] ? { title: m[2] } : {},
      textContent: m[3],
    });
    if (m[1].includes('marketing-assessments-bar-toggle')) {
      container.appendChild(btn);
    } else {
      bar.appendChild(btn);
    }
  }
  return container;
}

function runContentScript(opts = {}) {
  const hasBody = opts.body !== null;
  const body = hasBody ? opts.body || new MockElement('body') : null;
  const images = opts.images || [];
  const styleSheets = opts.styleSheets || [];
  const adoptedStyleSheets = opts.adoptedStyleSheets || [];
  const dispatchedEvents = [];
  const openedUrls = [];
  const copiedTexts = [];
  const promptAnswers = [...(opts.promptAnswers || [])];
  let getComputedStyleCalls = 0;

  let barContainer = null;
  const docListeners = new Map();

  if (body) {
    body.insertAdjacentHTML = (pos, html) => {
      assert.equal(pos, 'afterend');
      barContainer = parseBarMarkup(html);
      body.nextElementSibling = barContainer;
    };
  }

  const document = {
    body,
    images,
    title: opts.title ?? 'Test Page Title',
    styleSheets,
    adoptedStyleSheets,
    getElementById(id) {
      if (barContainer && barContainer.id === id) return barContainer;
      return body ? body._walk().find((e) => e.id === id) || null : null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      dispatchedEvents.push(ev.type);
      const fns = docListeners.get(ev.type) || [];
      for (const fn of fns) fn(ev);
      return true;
    },
  };

  const location = {
    hostname: opts.hostname || 'example.com',
    href: opts.href || 'https://example.com/page?a=1&b=2',
  };

  const windowObj = {
    location,
    getComputedStyle(el) {
      getComputedStyleCalls++;
      return el._computed;
    },
    open(url) {
      openedUrls.push(url);
    },
  };

  const sandbox = {
    document,
    window: windowObj,
    location,
    navigator: {
      clipboard: {
        writeText(text) {
          copiedTexts.push(text);
          return Promise.resolve();
        },
      },
    },
    chrome: {
      runtime: {
        getURL(rel) {
          return `chrome-extension://test-id/${rel}`;
        },
      },
    },
    CSSRule: { STYLE_RULE: 1, IMPORT_RULE: 3 },
    Event: class MockEvent {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    prompt() {
      return promptAnswers.length > 0 ? promptAnswers.shift() : null;
    },
  };

  compiledContentJs.runInNewContext(sandbox);

  return {
    body,
    document,
    getBar: () => barContainer,
    dispatchedEvents,
    openedUrls,
    copiedTexts,
    getComputedStyleCalls: () => getComputedStyleCalls,
    resetComputedStyleCalls: () => {
      getComputedStyleCalls = 0;
    },
  };
}

function makeStyleRule(selectorText, props = {}) {
  return {
    type: 1,
    selectorText,
    style: {
      getPropertyValue(prop) {
        return props[prop] || '';
      },
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Behavioral tests against real content.js
// ---------------------------------------------------------------------------
check('SVG / null document.body exits cleanly without throwing', () => {
  const ctx = runContentScript({ body: null });
  assert.equal(ctx.getBar(), null);
  assert.deepEqual(ctx.dispatchedEvents, []);
});

check('initial mount renders 14 assessment links, local icon URL, and dispatches mabar_loaded', () => {
  const ctx = runContentScript();
  const bar = ctx.getBar();
  assert.ok(bar, 'Toolbar container should be mounted');
  assert.ok(ctx.body.classList.contains('marketing-assessments-bar-enabled'));
  assert.deepEqual(ctx.dispatchedEvents, ['mabar_loaded']);
  assert.ok(bar.rawHTML.includes('chrome-extension://test-id/images/icon-16.png'));
  assert.doesNotMatch(bar.rawHTML, /<img\b[^>]*src="https?:/i);
  const links = bar.querySelectorAll('a');
  assert.equal(links.length, 14);
  const psi = links.find((a) => a.getAttribute('title') === 'PageSpeed / Lighthouse');
  assert.ok(psi);
  assert.ok(
    psi.getAttribute('href').includes(encodeURIComponent('https://example.com/page?a=1&b=2'))
  );
});

check('HTML characters in document.title are set via textContent (no raw HTML injection)', () => {
  const payload = '<img src=x onerror=alert(1)> & "quote"';
  const ctx = runContentScript({ title: payload });
  const bar = ctx.getBar();
  assert.ok(!bar.rawHTML.includes('<img src=x'), 'Title must not be interpolated into raw HTML');
  const titleBtn = bar.querySelector('.marketing-assessments-bar-title');
  assert.equal(titleBtn.textContent, payload);
});

check('missing-alt count & click highlight toggle only affect images without alt attribute', () => {
  const imgNoAlt1 = new MockElement('img');
  const imgEmptyAlt = new MockElement('img', { attrs: { alt: '' } });
  const imgWithAlt = new MockElement('img', { attrs: { alt: 'logo' } });
  const imgNoAlt2 = new MockElement('img');

  const ctx = runContentScript({ images: [imgNoAlt1, imgEmptyAlt, imgWithAlt, imgNoAlt2] });
  const imgBtn = ctx.getBar().querySelector('.marketing-assessments-bar-images');
  assert.equal(imgBtn.textContent, '2 imgs missing alt');

  ctx.getBar().dispatchEvent({ type: 'click', target: imgBtn });
  assert.equal(imgNoAlt1.classList.contains('assessment-image-missing-alt'), true);
  assert.equal(imgNoAlt2.classList.contains('assessment-image-missing-alt'), true);
  assert.equal(imgEmptyAlt.classList.contains('assessment-image-missing-alt'), false);
  assert.equal(imgWithAlt.classList.contains('assessment-image-missing-alt'), false);

  ctx.getBar().dispatchEvent({ type: 'click', target: imgBtn });
  assert.equal(imgNoAlt1.classList.contains('assessment-image-missing-alt'), false);
  assert.equal(imgNoAlt2.classList.contains('assessment-image-missing-alt'), false);
});

check('same-origin stylesheet fast-path shifts only top<40px fixed elements and skips non-candidates', () => {
  const body = new MockElement('body');
  const fixedTop = new MockElement('header', {
    classes: ['sticky-nav'],
    style: { marginBlockStart: '8px' },
    computed: { position: 'fixed', top: '0px', insetBlockStart: '0px' },
  });
  const fixed120 = new MockElement('div', {
    classes: ['sticky-nav'],
    computed: { position: 'fixed', top: '120px', insetBlockStart: '120px' },
  });
  const fixed40 = new MockElement('div', {
    classes: ['sticky-nav'],
    computed: { position: 'fixed', top: '40px', insetBlockStart: '40px' },
  });
  const fixedAuto = new MockElement('div', {
    classes: ['sticky-nav'],
    computed: { position: 'fixed', top: 'auto', insetBlockStart: 'auto' },
  });
  const wpAdmin = new MockElement('div', {
    id: 'wpadminbar',
    classes: ['sticky-nav'],
    computed: { position: 'fixed', top: '0px', insetBlockStart: '0px' },
  });
  body.appendChild(fixedTop);
  body.appendChild(fixed120);
  body.appendChild(fixed40);
  body.appendChild(fixedAuto);
  body.appendChild(wpAdmin);
  for (let i = 0; i < 50; i++) {
    body.appendChild(new MockElement('div'));
  }

  const ctx = runContentScript({
    body,
    styleSheets: [{ disabled: false, cssRules: [makeStyleRule('.sticky-nav', { position: 'fixed' })] }],
  });

  assert.equal(fixedTop.style.marginBlockStart, '40px');
  assert.equal(fixed120.style.marginBlockStart, '');
  assert.equal(fixed40.style.marginBlockStart, '');
  assert.equal(fixedAuto.style.marginBlockStart, '');
  assert.equal(wpAdmin.style.marginBlockStart, '');
  // Fast path: 4 non-wpadminbar candidates checked, NOT the 50 plain divs
  assert.equal(ctx.getComputedStyleCalls(), 4);
});

check('cross-origin stylesheet fallback skips SKIP_TAGS & SVG descendants and shifts top-fixed nodes', () => {
  const body = new MockElement('body');
  const fixedHeader = new MockElement('header', {
    computed: { position: 'fixed', top: '10px', insetBlockStart: '10px' },
  });
  const scriptEl = new MockElement('script', {
    computed: { position: 'fixed', top: '0px', insetBlockStart: '0px' },
  });
  const svgPath = new MockElement('path', {
    namespaceURI: 'http://www.w3.org/2000/svg',
    computed: { position: 'fixed', top: '0px', insetBlockStart: '0px' },
  });
  body.appendChild(fixedHeader);
  body.appendChild(scriptEl);
  body.appendChild(svgPath);

  const crossOriginSheet = {
    disabled: false,
    get cssRules() {
      throw new Error('SecurityError: cross-origin stylesheet');
    },
  };

  const ctx = runContentScript({ body, styleSheets: [crossOriginSheet] });
  assert.equal(fixedHeader.style.marginBlockStart, '40px');
  assert.equal(scriptEl.style.marginBlockStart, '');
  assert.equal(svgPath.style.marginBlockStart, '');
  assert.equal(ctx.getComputedStyleCalls(), 1);
});

check('hide toggle restores prior marginBlockStart in O(K) with 0 getComputedStyle calls; show re-shifts', () => {
  const body = new MockElement('body');
  const fixedTop = new MockElement('header', {
    classes: ['sticky-nav'],
    style: { marginBlockStart: '12px' },
    computed: { position: 'fixed', top: '0px', insetBlockStart: '0px' },
  });
  body.appendChild(fixedTop);

  const ctx = runContentScript({
    body,
    styleSheets: [{ disabled: false, cssRules: [makeStyleRule('.sticky-nav', { position: 'fixed' })] }],
  });
  assert.equal(fixedTop.style.marginBlockStart, '40px');

  const toggleBtn = ctx.getBar().querySelector('.marketing-assessments-bar-toggle');
  ctx.resetComputedStyleCalls();
  ctx.getBar().dispatchEvent({ type: 'click', target: toggleBtn });
  assert.equal(body.classList.contains('marketing-assessments-bar-hidden'), true);
  assert.equal(fixedTop.style.marginBlockStart, '12px');
  assert.equal(ctx.getComputedStyleCalls(), 0, 'Hiding must not re-scan computed styles');

  ctx.getBar().dispatchEvent({ type: 'click', target: toggleBtn });
  assert.equal(body.classList.contains('marketing-assessments-bar-hidden'), false);
  assert.equal(fixedTop.style.marginBlockStart, '40px');
});

check('Ctrl+Alt+M keyboard shortcut toggles bar visibility', () => {
  const ctx = runContentScript();
  ctx.document.dispatchEvent({ type: 'keydown', ctrlKey: false, altKey: true, key: 'm' });
  assert.equal(ctx.body.classList.contains('marketing-assessments-bar-hidden'), false);

  ctx.document.dispatchEvent({ type: 'keydown', ctrlKey: true, altKey: true, key: 'm' });
  assert.equal(ctx.body.classList.contains('marketing-assessments-bar-hidden'), true);

  ctx.document.dispatchEvent({ type: 'keydown', ctrlKey: true, altKey: true, key: 'm' });
  assert.equal(ctx.body.classList.contains('marketing-assessments-bar-hidden'), false);
});

check('clicking title button copies document.title to clipboard', () => {
  const ctx = runContentScript({ title: 'Acme Plumbing — Asheville NC' });
  const titleBtn = ctx.getBar().querySelector('.marketing-assessments-bar-title');
  ctx.getBar().dispatchEvent({ type: 'click', target: titleBtn });
  assert.deepEqual(ctx.copiedTexts, ['Acme Plumbing — Asheville NC']);
});

check('Facebook and Google NAP search buttons open expected search URLs and respect cancel', () => {
  const ctx = runContentScript({
    hostname: 'acme.test',
    promptAnswers: ['Acme', 'Asheville', 'Acme', 'Asheville', '828-555-0100', 'Acme', null],
  });
  const fbBtn = ctx.getBar().querySelector('.mabar-facebook-search');
  const napBtn = ctx.getBar().querySelector('.mabar-google-nap-search');

  ctx.getBar().dispatchEvent({ type: 'click', target: fbBtn });
  ctx.getBar().dispatchEvent({ type: 'click', target: napBtn });
  ctx.getBar().dispatchEvent({ type: 'click', target: fbBtn }); // canceled on 2nd prompt

  assert.deepEqual(ctx.openedUrls, [
    'https://www.facebook.com/search/top?q=Acme Asheville',
    'https://www.google.com/search?q=-site:acme.test Acme Asheville 828-555-0100',
  ]);
});

const elapsedMs = (performance.now() - t0).toFixed(1);
if (failed.length > 0) {
  for (const f of failed) {
    console.error(`FAIL: ${f.name}\n  ${f.err.stack || f.err}`);
  }
  console.error(`\n${passed.length} passed, ${failed.length} failed (${elapsedMs}ms)`);
  process.exit(1);
}

console.log(`PASS: ${passed.length}/${passed.length} checks in ${elapsedMs}ms`);
