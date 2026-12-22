#!/usr/bin/env node
'use strict';

/*
 * Gear Drop — end-to-end smoke suite (QA / task-1).
 *
 * Usage:            node tests/smoke.cjs
 * Optional env:     GEAR_DROP_URL=http://127.0.0.1:4183/
 *                   CHROME_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
 *                   QA_RETRIES=1        (extra full retries per failing test)
 *                   QA_HEADFUL=1        (watch the run)
 *
 * Every test gets a fresh browser context. The page clock is installed before
 * navigation and paused, so gameplay time only moves when the test advances it.
 * Sound is muted through localStorage before load to keep AudioContext out of
 * the fake-timer sandbox. Real mouse moves/down/up, real touch events (CDP /
 * touchscreen.tap) and real key presses are used for every interaction.
 *
 * Artifacts on failure: tests/qa-artifacts/<test-slug>.png
 * Machine-readable result: tests/last-run.json
 */

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const util = require('util');

const TESTS_DIR = __dirname;
const BASE_URL = process.env.GEAR_DROP_URL || 'http://127.0.0.1:4183/';
const CHROME_PATH = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ARTIFACTS_DIR = path.join(TESTS_DIR, 'qa-artifacts');
const LAST_RUN_PATH = path.join(TESTS_DIR, 'last-run.json');
const FAKE_EPOCH = new Date('2026-01-01T00:00:00.000Z');
const DEFAULT_VIEWPORT = { width: 1440, height: 900 };

// ---------------------------------------------------------------------------
// Game knowledge used for oracles (the brief / UI is asserted to match these).
// ---------------------------------------------------------------------------
const GEAR_IDS = ['deagle', 'smoke', 'ak', 'scout'];
const OWNER_IDS = ['niko', 'karrigan', 'im', 'danking'];
const GEAR_TO_OWNER = { deagle: 'niko', smoke: 'karrigan', ak: 'im', scout: 'danking' };
const OWNER_TO_GEAR = { niko: 'deagle', karrigan: 'smoke', im: 'ak', danking: 'scout' };
const GEAR_META = {
  deagle: { name: 'Desert Eagle', category: 'Pistol', code: 'G-01' },
  smoke: { name: 'Smoke Bomb', category: 'Grenade', code: 'G-02' },
  ak: { name: 'AK-47', category: 'Rifle', code: 'G-03' },
  scout: { name: 'Scout', category: 'Sniper', code: 'G-04' }
};
// Exact mappings as shown in the pre-match brief (in its display order).
const BRIEF_PAIRS = [
  ['Smoke Bomb', 'karrigan'],
  ['Desert Eagle', 'niko'],
  ['Scout', 'danking'],
  ['AK-47', 'im']
];
const BRIEF_ORDER = ['smoke', 'deagle', 'scout', 'ak'];
const STATE_KEYS = [
  'phase', 'remainingMs', 'score', 'deliveries', 'attempts', 'accuracy', 'wave', 'waveDelivered',
  'wavesCleared', 'gearStates', 'selectedGear', 'order', 'bestScore', 'currentModalMode', 'dragging'
];

// ---------------------------------------------------------------------------
// Tiny test harness
// ---------------------------------------------------------------------------
const results = [];
let browser = null;
let activeT = null;

class AssertionError extends Error {}

function show(value) {
  return util.inspect(value, { depth: 5, breakLength: 160, compact: true, maxStringLength: 400 });
}

function makeT(name) {
  const t = {
    name,
    checks: 0,
    details: {},
    contexts: [],
    ok(condition, message, detail) {
      t.checks += 1;
      if (!condition) {
        throw new AssertionError(message + (detail !== undefined ? ` — ${detail}` : ''));
      }
    },
    eq(actual, expected, message) {
      t.checks += 1;
      if (!util.isDeepStrictEqual(actual, expected)) {
        throw new AssertionError(`${message} — expected ${show(expected)}, got ${show(actual)}`);
      }
    },
    neq(actual, unexpected, message) {
      t.checks += 1;
      if (util.isDeepStrictEqual(actual, unexpected)) {
        throw new AssertionError(`${message} — value should differ from ${show(unexpected)}`);
      }
    },
    near(actual, expected, tolerance, message) {
      t.checks += 1;
      if (typeof actual !== 'number' || !Number.isFinite(actual) || Math.abs(actual - expected) > tolerance) {
        throw new AssertionError(`${message} — expected ${expected} ±${tolerance}, got ${actual}`);
      }
    },
    includes(haystack, needle, message) {
      t.checks += 1;
      if (typeof haystack !== 'string' || !haystack.includes(needle)) {
        throw new AssertionError(`${message} — expected to include ${show(needle)}, got ${show(haystack)}`);
      }
    },
    info(key, value) {
      t.details[key] = value;
    }
  };
  return t;
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms in "${label}"`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

const TRANSIENT_RE = /SyntaxError|Unexpected token|net::ERR_ABORTED|net::ERR_CONNECTION|Execution context was destroyed|Target page, context or browser has been closed|socket hang up/i;

function pow(n) { return Math.pow(n, 2); }

// ---------------------------------------------------------------------------
// Page / DOM helpers
// ---------------------------------------------------------------------------
function fmtTime(ms) {
  const tenths = Math.max(0, Math.ceil(ms / 100));
  const totalSeconds = Math.floor(tenths / 10);
  const tenth = tenths % 10;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenth}`;
}

function padScore(value) {
  return String(Math.max(0, Math.floor(Number(value) || 0))).padStart(4, '0');
}

function norm(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function squish(text) {
  return norm(text).replace(/\s+/g, '');
}

function plain(text) {
  // Normalise the typographic minus / apostrophe used by the UI copy.
  return String(text == null ? '' : text).replace(/\u2212/g, '-').replace(/\u2019/g, "'").replace(/\u2018/g, "'");
}

async function openPage(t, options = {}) {
  const contextOptions = Object.assign({ viewport: options.viewport || DEFAULT_VIEWPORT }, options.contextOptions || {});
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(90000);
  const logs = { consoleErrors: [], consoleWarnings: [], pageErrors: [], failedRequests: [], badResponses: [] };
  page.on('pageerror', (error) => logs.pageErrors.push(String((error && error.stack) || error)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') logs.consoleErrors.push(msg.text());
    else if (msg.type() === 'warning') logs.consoleWarnings.push(msg.text());
  });
  page.on('requestfailed', (request) => {
    logs.failedRequests.push(`${request.method()} ${request.url()} :: ${request.failure() ? request.failure().errorText : 'unknown'}`);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) logs.badResponses.push(`${response.status()} ${response.url()}`);
  });

  // Deterministic audio: mute before any game script runs.
  if (options.mute !== false) {
    await page.addInitScript(() => {
      try { localStorage.setItem('geardrop.muted.v1', '1'); } catch (_) { /* ignore */ }
    });
  }
  // Seed arbitrary localStorage values before load (used for best-score tests).
  if (options.seed) {
    await page.addInitScript((entries) => {
      try { Object.keys(entries).forEach((key) => localStorage.setItem(key, entries[key])); } catch (_) { /* ignore */ }
    }, options.seed);
  }
  if (typeof options.init === 'function') await page.addInitScript(options.init);

  t.ok(fs.existsSync(CHROME_PATH), `Chrome executable exists at ${CHROME_PATH}`);
  const useClock = options.clock !== false;
  if (useClock) await page.clock.install({ time: FAKE_EPOCH });
  await page.goto(BASE_URL, { waitUntil: 'load', timeout: 90000 });
  await page.waitForFunction(() => !!(window.__GEAR_DROP__ && typeof window.__GEAR_DROP__.getState === 'function'), null, { timeout: 45000 });
  if (useClock) {
    // pauseAt uses a time strictly in the future of the fake wall clock, which
    // keeps flowing in real time between install and this call.
    let pausedOk = false;
    let lastPauseError = null;
    for (let pauseAttempt = 0; pauseAttempt < 6 && !pausedOk; pauseAttempt += 1) {
      try {
        const pageNow = await page.evaluate(() => Date.now());
        await page.clock.pauseAt(new Date(pageNow + 5000));
        pausedOk = true;
      } catch (pauseError) {
        lastPauseError = pauseError;
        if (!/Cannot fast-forward to the past/i.test(String(pauseError && pauseError.message))) throw pauseError;
      }
    }
    if (!pausedOk) throw lastPauseError;
  }
  const ctx = { page, context, logs, options };
  t.contexts.push(ctx);
  return ctx;
}

async function state(page) {
  return page.evaluate(() => window.__GEAR_DROP__.getState());
}

async function rawText(page, selector) {
  return page.locator(selector).first().textContent();
}

async function overlayInfo(page) {
  return page.evaluate(() => {
    const overlay = document.querySelector('#overlay');
    const modal = document.querySelector('#modal');
    const style = getComputedStyle(overlay);
    const rect = modal.getBoundingClientRect();
    return {
      overlayHidden: overlay.hidden,
      overlayDisplay: style.display,
      overlayVisible: !overlay.hidden && style.display !== 'none' && style.visibility !== 'hidden',
      modalMode: modal.dataset.mode,
      modalRole: modal.getAttribute('role'),
      modalAriaModal: modal.getAttribute('aria-modal'),
      modalLabelledBy: modal.getAttribute('aria-labelledby'),
      titleText: modal.querySelector('#modalTitle') ? modal.querySelector('#modalTitle').textContent : null,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom },
      mainInert: document.querySelector('#gameMain').inert,
      mainAriaHidden: document.querySelector('#gameMain').getAttribute('aria-hidden')
    };
  });
}

async function toastInfo(page) {
  return page.evaluate(() => {
    const toast = document.querySelector('#toast');
    return {
      cls: toast.className,
      shown: toast.classList.contains('is-show'),
      kind: (toast.className.match(/toast-(success|error|wave|info)/) || [])[1] || null,
      title: document.querySelector('#toastTitle').textContent,
      detail: document.querySelector('#toastDetail').textContent
    };
  });
}

async function expectToast(t, page, expected) {
  const toast = await toastInfo(page);
  if (expected.kind) t.ok(toast.cls.split(/\s+/).includes(`toast-${expected.kind}`), `toast has kind ${expected.kind} (class "${toast.cls}")`);
  t.eq(toast.shown, expected.shown !== false, `toast visibility (class "${toast.cls}")`);
  if (expected.title !== undefined) t.eq(toast.title, expected.title, 'toast title');
  if (expected.titleIncludes) t.includes(toast.title, expected.titleIncludes, 'toast title fragment');
  if (expected.plainTitle !== undefined) t.eq(plain(toast.title), expected.plainTitle, 'toast title (typography-normalised)');
  if (expected.detail !== undefined) t.eq(toast.detail, expected.detail, 'toast detail');
  if (expected.detailIncludes) t.includes(toast.detail, expected.detailIncludes, 'toast detail fragment');
  if (expected.plainDetail !== undefined) t.eq(plain(toast.detail), expected.plainDetail, 'toast detail (typography-normalised)');
  return toast;
}

async function gearUI(page, gearId) {
  return page.evaluate((id) => {
    const card = document.querySelector(`#gearTray .gear-card[data-gear="${id}"]`);
    if (!card) return null;
    return {
      cls: card.className,
      pressed: card.getAttribute('aria-pressed'),
      disabled: card.getAttribute('aria-disabled'),
      tabIndex: card.tabIndex,
      role: card.getAttribute('role'),
      label: card.getAttribute('aria-label'),
      name: (card.querySelector('.gear-name') || {}).textContent || null,
      category: (card.querySelector('.gear-cat') || {}).textContent || null,
      code: (card.querySelector('.gear-code') || {}).textContent || null
    };
  }, gearId);
}

async function ownerUI(page, ownerId) {
  return page.evaluate((id) => {
    const card = document.querySelector(`#owners .owner-card[data-owner="${id}"]`);
    if (!card) return null;
    return {
      cls: card.className,
      role: card.getAttribute('role'),
      tabIndex: card.tabIndex,
      label: card.getAttribute('aria-label'),
      gear: card.dataset.gear,
      status: card.querySelector('.owner-status-text').textContent,
      hint: card.querySelector('.owner-hint-text').textContent,
      name: card.querySelector('.owner-name').textContent
    };
  }, ownerId);
}

async function activeInfo(page) {
  return page.evaluate(() => {
    const a = document.activeElement;
    if (!a) return null;
    return {
      tag: a.tagName,
      id: a.id || null,
      cls: typeof a.className === 'string' ? a.className : '',
      gear: a.dataset ? a.dataset.gear || null : null,
      owner: a.dataset ? a.dataset.owner || null : null,
      action: a.dataset ? a.dataset.action || null : null
    };
  });
}

async function modalPairs(page) {
  return page.$$eval('#modal .pair', (nodes) => nodes.map((node) => ({
    gear: (node.querySelector('.pair-gear-name') || {}).textContent || '',
    owner: (node.querySelector('.pair-owner') || {}).textContent || '',
    arrow: (node.querySelector('.pair-arrow') || {}).textContent || '',
    avatar: (() => {
      const img = node.querySelector('.pair-avatar');
      return img ? { src: img.getAttribute('src'), loaded: img.complete && img.naturalWidth > 0 } : null;
    })(),
    label: node.getAttribute('aria-label'),
    role: node.getAttribute('role')
  })));
}

async function expectExactPairs(t, page, where) {
  const pairs = await modalPairs(page);
  t.eq(pairs.length, 4, `${where}: dossier lists four pairings`);
  // The brief's display order is a design choice; the mapping itself is exact.
  t.eq(pairs.map((p) => [p.gear.trim(), p.owner.trim()]).sort(), BRIEF_PAIRS.slice().sort(), `${where}: exact gear -> owner mappings`);
  t.eq(pairs.map((p) => p.arrow.trim()), ['→', '→', '→', '→'], `${where}: every pairing uses an arrow`);
  t.eq(pairs.map((p) => p.label), pairs.map((p) => `${p.gear.trim()} goes to ${p.owner.trim()}`), `${where}: pair aria-labels name the exact displayed pairing`);
  t.eq(pairs.map((p) => `${p.gear.trim()} goes to ${p.owner.trim()}`).sort(), BRIEF_PAIRS.map(([gear, owner]) => `${gear} goes to ${owner}`).sort(), `${where}: pair aria-labels carry the exact mappings`);
  t.eq(pairs.map((p) => p.role), ['group', 'group', 'group', 'group'], `${where}: pair roles`);
  t.eq(pairs.map((p) => p.owner.trim() + ':' + (p.avatar ? p.avatar.src : '')).sort(), [
    'danking:assets/players/danking.png',
    'im:assets/players/im.png',
    'karrigan:assets/players/karrigan.png',
    'niko:assets/players/niko.png'
  ], `${where}: dossier avatar photos match their owners`);
  t.eq(pairs.map((p) => !!(p.avatar && p.avatar.loaded)), [true, true, true, true], `${where}: all dossier avatar photos loaded`);
}

async function expectTrayMatchesState(t, page, s, label) {
  const cards = await page.$$eval('#gearTray .gear-card', (nodes) => nodes.map((node) => ({
    gear: node.dataset.gear,
    cls: node.className,
    pressed: node.getAttribute('aria-pressed'),
    disabled: node.getAttribute('aria-disabled'),
    tabIndex: node.tabIndex,
    role: node.getAttribute('role'),
    name: (node.querySelector('.gear-name') || {}).textContent || '',
    category: (node.querySelector('.gear-cat') || {}).textContent || '',
    code: (node.querySelector('.gear-code') || {}).textContent || '',
    hasArt: !!node.querySelector('svg.gear-art use')
  })));
  t.eq(cards.map((c) => c.gear), s.order, `${label}: DOM tray order matches state.order`);
  t.eq(cards.map((c) => c.gear).slice().sort(), GEAR_IDS.slice().sort(), `${label}: tray is a permutation of the four gear ids`);
  t.eq(new Set(s.order).size, 4, `${label}: tray order has no duplicates`);
  for (const card of cards) {
    const meta = GEAR_META[card.gear];
    t.eq(card.name.trim(), meta.name, `${label}: ${card.gear} display name`);
    t.eq(card.category.trim(), meta.category, `${label}: ${card.gear} category`);
    t.eq(card.code.trim(), meta.code, `${label}: ${card.gear} gear code`);
    t.eq(card.role, 'button', `${label}: ${card.gear} card is a button role`);
    t.eq(card.hasArt, true, `${label}: ${card.gear} card renders its SVG art`);
    const delivered = s.gearStates[card.gear] === 'delivered';
    t.eq(card.cls.split(/\s+/).includes('is-delivered'), delivered, `${label}: ${card.gear} delivered class matches state`);
    t.eq(card.pressed, s.selectedGear === card.gear && !delivered ? 'true' : 'false', `${label}: ${card.gear} aria-pressed matches selection`);
    t.eq(card.disabled, delivered ? 'true' : 'false', `${label}: ${card.gear} aria-disabled reflects delivery`);
    t.eq(card.tabIndex, delivered ? -1 : 0, `${label}: ${card.gear} tabIndex reflects delivery`);
  }
  return cards;
}

async function expectOwners(t, page, label) {
  const owners = await page.$$eval('#owners .owner-card', (nodes) => nodes.map((node) => ({
    owner: node.dataset.owner,
    gear: node.dataset.gear,
    role: node.getAttribute('role'),
    name: (node.querySelector('.owner-name') || {}).textContent || '',
    photo: (() => {
      const img = node.querySelector('.owner-portrait .owner-photo');
      return img ? { src: img.getAttribute('src'), loaded: img.complete && img.naturalWidth > 0 } : null;
    })()
  })));
  t.eq(owners.map((o) => o.owner), OWNER_IDS, `${label}: four owners rendered in order`);
  t.eq(owners.map((o) => o.gear), OWNER_IDS.map((id) => OWNER_TO_GEAR[id]), `${label}: owner cards carry the mapped gear`);
  t.eq(owners.map((o) => o.name.trim()), OWNER_IDS, `${label}: owner names visible`);
  t.eq(owners.map((o) => o.role), ['button', 'button', 'button', 'button'], `${label}: owner cards have button role`);
  t.eq(owners.map((o) => o.owner + ':' + (o.photo ? o.photo.src : '')), [
    'niko:assets/players/niko.png',
    'karrigan:assets/players/karrigan.png',
    'im:assets/players/im.png',
    'danking:assets/players/danking.png'
  ], `${label}: each owner card shows their assigned photo`);
  t.eq(owners.map((o) => !!(o.photo && o.photo.loaded)), [true, true, true, true], `${label}: all owner photos loaded`);
  return owners;
}

function seatStyle(ownerId) {
  return `.owner-card[data-owner="${ownerId}"]`;
}

// ---------------------------------------------------------------------------
// Interaction helpers (real mouse / keyboard / touch)
// ---------------------------------------------------------------------------
async function clickSelector(t, page, selector) {
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: 'visible', timeout: 15000 });
  await loc.scrollIntoViewIfNeeded();
  const box = await loc.boundingBox();
  t.ok(box && box.width > 0 && box.height > 0, `clickable element ${selector} has a box`);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const vp = page.viewportSize();
  t.ok(x >= 0 && y >= 0 && x <= vp.width && y <= vp.height, `${selector} center (${x.toFixed(1)}, ${y.toFixed(1)}) is inside the viewport for a real click`);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
  return { x, y };
}

async function dragGearToOwner(t, page, gearId, ownerId, opts = {}) {
  const src = page.locator(`#gearTray .gear-card[data-gear="${gearId}"]`);
  const dst = page.locator(`#owners .owner-card[data-owner="${ownerId}"]`);
  t.eq(await src.count(), 1, `drag source ${gearId} exists`);
  t.eq(await dst.count(), 1, `drop target ${ownerId} exists`);
  const sb = await src.boundingBox();
  const db = await dst.boundingBox();
  t.ok(sb && db, `drag boxes available for ${gearId} -> ${ownerId}`);
  const sx = sb.x + sb.width / 2;
  const sy = sb.y + sb.height / 2;
  const tx = db.x + db.width / 2;
  const ty = db.y + db.height / 2;
  const vp = page.viewportSize();
  for (const [name, px, py] of [['source', sx, sy], ['target', tx, ty]]) {
    t.ok(px >= 0 && py >= 0 && px <= vp.width && py <= vp.height, `${name} point (${px.toFixed(1)}, ${py.toFixed(1)}) inside ${vp.width}x${vp.height} viewport`);
  }
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 10, sy - 8, { steps: 3 });
  if (opts.checkStart !== false) {
    const mid = await state(page);
    t.eq(mid.dragging, true, 'drag starts after crossing the 6px threshold');
    const ghostForGear = await page.evaluate((name) => Array.from(document.querySelectorAll('.gear-ghost'))
      .filter((ghost) => ((ghost.querySelector('.gear-name') || {}).textContent || '') === name).length, GEAR_META[gearId].name);
    t.eq(ghostForGear, 1, `exactly one ghost preview for ${gearId} rendered while dragging`);
    t.eq(await page.evaluate(() => document.body.classList.contains('is-dragging')), true, 'body flagged as dragging');
    const srcCls = await src.getAttribute('class');
    t.ok(srcCls.split(/\s+/).includes('is-dragging-source'), 'source card marked as drag source');
    t.eq(mid.selectedGear, null, 'mouse drag does not leave the gear selected');
  }
  await page.mouse.move(tx, ty, { steps: opts.steps || 10 });
  if (opts.checkHover !== false) {
    const over = await page.evaluate(() => Array.from(document.querySelectorAll('#owners .owner-card.is-drag-over')).map((node) => node.dataset.owner));
    t.eq(over, [ownerId], `only ${ownerId} is highlighted as the drop target`);
    const mid = await state(page);
    t.eq(mid.dragging, true, 'drag is still active over the owner');
    if (opts.hoverStatus !== undefined) {
      const ui = await ownerUI(page, ownerId);
      t.eq(ui.status, opts.hoverStatus, `hover status on ${ownerId}`);
      t.eq(ui.hint, opts.hoverHint, `hover hint text on ${ownerId}`);
    }
  }
  if (opts.beforeDrop) await opts.beforeDrop();
  await page.mouse.up();
  return { sx, sy, tx, ty };
}

async function touchTap(t, page, selector) {
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: 'visible', timeout: 15000 });
  const vp = page.viewportSize();
  let box = await loc.boundingBox();
  const fullyVisible = box && box.x >= 0 && box.y >= 0 && box.x + box.width <= vp.width && box.y + box.height <= vp.height;
  (t.details.touchTapLog = t.details.touchTapLog || []).push({ selector, fullyVisible: !!fullyVisible, box: box ? { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) } : null });
  if (!fullyVisible) {
    // Programmatic scrolling right before a touchscreen tap can make Chromium
    // swallow the synthesized click (the tap becomes a scroll gesture), so only
    // scroll when needed and let the scroll settle in real time.
    await loc.scrollIntoViewIfNeeded();
    await page.waitForTimeout(180);
    box = await loc.boundingBox();
  }
  t.ok(box && box.width > 0 && box.height > 0, `touch target ${selector} has a box`);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  t.ok(x >= 0 && y >= 0 && x <= vp.width && y <= vp.height, `touch target ${selector} center inside viewport`);
  await page.touchscreen.tap(x, y);
  return { x, y };
}

async function touchDragGear(t, page, cdp, gearId, ownerId, opts = {}) {
  const src = page.locator(`#gearTray .gear-card[data-gear="${gearId}"]`);
  const dst = page.locator(`#owners .owner-card[data-owner="${ownerId}"]`);
  await src.scrollIntoViewIfNeeded();
  const sb = await src.boundingBox();
  const db = await dst.boundingBox();
  t.ok(sb && db, `touch drag boxes available for ${gearId} -> ${ownerId}`);
  const sx = sb.x + sb.width / 2;
  const sy = sb.y + sb.height / 2;
  const tx = db.x + db.width / 2;
  const ty = db.y + db.height / 2;
  const vp = page.viewportSize();
  for (const [name, px, py] of [['source', sx, sy], ['target', tx, ty]]) {
    t.ok(px >= 0 && py >= 0 && px <= vp.width && py <= vp.height, `touch ${name} point (${px.toFixed(1)}, ${py.toFixed(1)}) inside viewport`);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: sx, y: sy, id: 1, radiusX: 8, radiusY: 8, force: 1 }] });
  for (let i = 1; i <= 12; i += 1) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: sx + ((tx - sx) * i) / 12, y: sy + ((ty - sy) * i) / 12, id: 1, radiusX: 8, radiusY: 8, force: 1 }]
    });
  }
  if (opts.midDrag) await opts.midDrag();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  // Let Chromium's touch gesture recognizer settle before another tap.
  await page.waitForTimeout(120);
  return { sx, sy, tx, ty };
}

// ---------------------------------------------------------------------------
// Shared assertions
// ---------------------------------------------------------------------------
async function assertClean(t, ctx) {
  t.eq(ctx.logs.pageErrors, [], 'no uncaught page errors');
  t.eq(ctx.logs.consoleErrors, [], 'no console errors');
  t.eq(ctx.logs.failedRequests, [], 'no failed network requests');
  t.eq(ctx.logs.badResponses, [], 'no HTTP 4xx/5xx responses');
  if (ctx.logs.consoleWarnings.length) t.info('consoleWarnings', ctx.logs.consoleWarnings.slice());
}

async function pause(page) { await page.clock.runFor(50); }

async function startViaMouse(t, page) {
  await clickSelector(t, page, '#modal [data-action="start"]');
  const s = await state(page);
  t.eq(s.phase, 'playing', 'START MATCH enters playing phase');
  t.eq(s.currentModalMode, null, 'START MATCH closes the brief overlay');
  return s;
}

// Apply a temporary visibilitychange simulation: patch document.hidden /
// visibilityState, then dispatch the real event the game listens for.
async function setDocumentHidden(page, hidden) {
  await page.evaluate((isHidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => isHidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (isHidden ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

async function measureOverflow(t, page, label, expectedWidth) {
  const m = await page.evaluate(() => {
    const de = document.documentElement;
    const body = document.body;
    return {
      innerWidth: window.innerWidth,
      docClientWidth: de.clientWidth,
      docScrollWidth: de.scrollWidth,
      bodyClientWidth: body.clientWidth,
      bodyScrollWidth: body.scrollWidth,
      scrollX: window.scrollX
    };
  });
  t.eq(m.innerWidth, expectedWidth, `${label}: window.innerWidth is ${expectedWidth}`);
  t.ok(m.docScrollWidth <= m.docClientWidth + 1, `${label}: no horizontal document overflow (scrollWidth ${m.docScrollWidth} vs clientWidth ${m.docClientWidth})`);
  t.ok(m.bodyScrollWidth <= Math.max(m.bodyClientWidth, m.innerWidth) + 1, `${label}: body does not overflow horizontally (body scrollWidth ${m.bodyScrollWidth}, client ${m.bodyClientWidth}, innerWidth ${m.innerWidth})`);
  await page.evaluate(() => window.scrollTo(9999, window.scrollY));
  const scrollX = await page.evaluate(() => window.scrollX);
  t.eq(scrollX, 0, `${label}: attempting to scroll right leaves scrollX at 0`);
  await page.evaluate(() => window.scrollTo(0, window.scrollY));
  return m;
}

async function assertWithinViewportWidth(t, page, selector, label, expectedWidth) {
  const rects = await page.$$eval(selector, (nodes) => nodes.filter((node) => {
    const r = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }).map((node) => {
    const r = node.getBoundingClientRect();
    return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10, text: (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30) };
  }));
  t.ok(rects.length > 0, `${label}: found visible elements for ${selector}`);
  const offenders = rects.filter((r) => r.left < -1 || r.right > expectedWidth + 1);
  t.eq(offenders, [], `${label}: ${selector} stays within the horizontal viewport (0..${expectedWidth}px)`);
}

// ===========================================================================
// TESTS
// ===========================================================================
const tests = [];
function test(name, fn, timeoutMs) { tests.push({ name, fn, timeoutMs: timeoutMs || 180000 }); }

// ---- 1. Brief -------------------------------------------------------------
test('Brief shows exact gear→owner mappings and Start button works', async (t) => {
  const { page } = await openPage(t);
  const s = await state(page);
  t.eq(s.phase, 'brief', 'boots into brief phase');
  t.eq(s.currentModalMode, 'brief', 'brief modal active');
  const ov = await overlayInfo(page);
  t.eq(ov.overlayVisible, true, 'overlay visible in brief');
  t.eq(ov.modalMode, 'brief', 'modal data-mode=brief');
  t.eq(ov.modalRole, 'dialog', 'modal role=dialog');
  t.eq(ov.modalAriaModal, 'true', 'modal aria-modal=true');
  t.eq(ov.modalLabelledBy, 'modalTitle', 'modal labelled by modalTitle');
  t.includes(norm(ov.titleText), 'KNOW THE LEGEND.', 'brief heading visible');
  t.eq(ov.mainInert, true, 'background main inert under brief');
  t.eq(norm(await rawText(page, '#modal .dossier-title')), 'THE DOSSIER', 'dossier panel present in brief');
  await expectExactPairs(t, page, 'brief');

  // Gear cards and owners visible behind the brief show the same data.
  await expectOwners(t, page, 'brief');
  const cards = await expectTrayMatchesState(t, page, s, 'brief');
  t.eq(cards.every((c) => !c.cls.split(/\s+/).includes('is-delivered') && c.pressed === 'false' && c.tabIndex === 0), true, 'brief tray cards start fresh and idle');
  t.eq(s.order, BRIEF_ORDER, 'brief tray uses the fixed tutorial order');
  t.eq(s.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'all gear starts in tray state');
  t.eq(await rawText(page, '#timer'), '01:00.0', 'timer displays 01:00.0 in brief');
  t.eq(await rawText(page, '#score'), '0000', 'score displays 0000 in brief');
  t.eq(norm(await rawText(page, '#modal .best-badge')), 'PERSONAL BEST 0000', 'fresh profile shows personal best 0000');
  t.eq(await rawText(page, '#bestScore'), '0000', 'top best chip is 0000');
  t.eq(await page.locator('#dossierBtn').isDisabled(), true, 'Dossier button disabled in brief');

  // Brief is not on the clock.
  await page.clock.runFor(2000);
  let after = await state(page);
  t.eq(after.phase, 'brief', 'brief does not run the match clock');
  t.eq(await rawText(page, '#timer'), '01:00.0', 'timer stays 01:00.0 while on the brief');
  t.eq(after.remainingMs, 60000, 'remainingMs stays 60000 in brief');

  // Start button — real mouse click.
  await clickSelector(t, page, '#modal [data-action="start"]');
  after = await state(page);
  t.eq(after.phase, 'playing', 'Start button starts the match');
  t.eq(after.currentModalMode, null, 'brief modal is dismissed');
  t.eq(after.remainingMs, 60000, 'match starts with a full 60s budget');
  const ov2 = await overlayInfo(page);
  t.eq(ov2.overlayHidden, true, 'overlay hidden after Start');
  t.eq(ov2.mainInert, false, 'background main no longer inert');
  t.eq(await rawText(page, '#timer'), '01:00.0', 'HUD timer shows 01:00.0 immediately after Start');
  t.eq(await page.locator('#dossierBtn').isEnabled(), true, 'Dossier button enabled while playing');
  await page.clock.runFor(100);
  after = await state(page);
  t.ok(after.remainingMs < 60000 && after.remainingMs > 59850, `timer starts counting down after Start (remainingMs=${after.remainingMs})`);
  t.eq(await rawText(page, '#timer'), fmtTime(after.remainingMs), 'HUD timer text matches remainingMs while running');
  await assertClean(t, t.contexts[0]);
});

// ---- 2. Start state & mapping data ---------------------------------------
test('Start shows 60.0s clock, four gear cards and four owners with correct mapping data', async (t) => {
  const { page } = await openPage(t);
  const s0 = await startViaMouse(t, page);
  for (const key of STATE_KEYS) t.ok(Object.prototype.hasOwnProperty.call(s0, key), `__GEAR_DROP__.getState() exposes "${key}"`);
  t.eq(s0.phase, 'playing', 'phase playing after Start');
  t.eq(s0.remainingMs, 60000, 'full 60s at Start');
  t.eq(await rawText(page, '#timer'), '01:00.0', 'timer reads 01:00.0 at Start');
  t.eq(await rawText(page, '#score'), '0000', 'score reads 0000 at Start');
  t.eq(await rawText(page, '#wave'), '01', 'wave HUD reads 01');
  t.eq(await rawText(page, '#waveLabel'), '01', 'wave progress label reads 01');
  t.eq(await page.locator('#wavePips .pip').count(), 4, 'four wave pips rendered');
  t.eq(await page.locator('#wavePips .pip.is-filled').count(), 0, 'no wave pips filled at Start');
  t.eq(s0.order.slice().sort(), GEAR_IDS.slice().sort(), 'match tray order is a permutation of all four gear ids');
  await expectTrayMatchesState(t, page, s0, 'start');
  await expectOwners(t, page, 'start');
  for (const id of OWNER_IDS) {
    const ui = await ownerUI(page, id);
    const gearName = GEAR_META[OWNER_TO_GEAR[id]].name;
    t.eq(ui.gear, OWNER_TO_GEAR[id], `owner ${id} data-gear mapping`);
    t.eq(ui.status, 'READY', `owner ${id} status READY at Start`);
    t.eq(ui.hint, 'DRAG GEAR HERE', `owner ${id} hint at Start`);
    t.eq(ui.tabIndex, 0, `owner ${id} focusable`);
    t.eq(ui.label, `${id}, owner ${OWNER_IDS.indexOf(id) + 1}. Drop ${gearName} here.`, `owner ${id} aria-label at Start`);
    t.eq(ui.cls.split(/\s+/).includes('is-filled'), false, `owner ${id} not filled at Start`);
    t.eq(ui.cls.split(/\s+/).includes('is-target'), false, `owner ${id} not highlighted at Start`);
  }
  t.eq(s0.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'all gear in tray at Start');
  t.eq(s0.selectedGear, null, 'nothing selected at Start');
  t.eq(s0.score, 0, 'score 0 at Start');
  t.eq(s0.deliveries, 0, 'deliveries 0 at Start');
  t.eq(s0.attempts, 0, 'attempts 0 at Start');
  t.eq(s0.accuracy, 0, 'accuracy 0 at Start');
  t.eq(s0.wave, 1, 'wave 1 at Start');
  t.eq(s0.wavesCleared, 0, 'wavesCleared 0 at Start');
  t.eq(s0.transition, false, 'not in transition at Start');
  t.eq(s0.dragging, false, 'not dragging at Start');
  t.eq(s0.bestScore, 0, 'bestScore 0 on fresh storage');
  t.eq(await page.locator('.gear-ghost').count(), 0, 'no drag ghost at Start');

  // Clock ticks down from 60s, not from a shorter value.
  await page.clock.runFor(1000);
  const s1 = await state(page);
  t.ok(s1.remainingMs <= 59030 && s1.remainingMs >= 58900, `after 1s of fake time ~59s remain (remainingMs=${s1.remainingMs})`);
  t.eq(await rawText(page, '#timer'), fmtTime(s1.remainingMs), 'HUD timer text matches remainingMs after 1s');
  const fillPx = await page.evaluate(() => document.querySelector('#timeFill').getBoundingClientRect().width);
  const trackPx = await page.evaluate(() => document.querySelector('#timeCell .time-track').getBoundingClientRect().width);
  t.ok(fillPx > trackPx * 0.95 && fillPx <= trackPx + 1, `time bar nearly full after 1s (fill ${fillPx.toFixed(1)}px of ${trackPx.toFixed(1)}px)`);
  await assertClean(t, t.contexts[0]);
});

// ---- 3. Mouse drag wave clear ---------------------------------------------
test('Mouse drag: all four correct pairings score +100 each, wave bonus +50, score 450, wave advances with reshuffled fresh tray', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  const firstOrder = s.order.slice();
  t.eq(s.remainingMs, 60000, 'clock starts at 60s for drag test');
  await page.clock.runFor(32);

  for (let i = 0; i < 4; i += 1) {
    const gear = firstOrder[i];
    const owner = GEAR_TO_OWNER[gear];
    const last = i === 3;
    const before = await state(page);
    await dragGearToOwner(t, page, gear, owner, {
      hoverStatus: 'RELEASE',
      hoverHint: 'RELEASE TO DELIVER'
    });
    const after = await state(page);
    const expectedScore = (i + 1) * 100 + (last ? 50 : 0);
    t.eq(after.score, expectedScore, `drop ${i + 1}/4 (${gear}→${owner}) score`);
    if (!last) t.eq(after.score - before.score, 100, `correct drop ${i + 1} pays exactly +100`);
    else t.eq(after.score - before.score, 150, 'final drop pays +100 plus the +50 wave clear bonus');
    t.eq(after.deliveries, i + 1, `deliveries after drop ${i + 1}`);
    t.eq(after.attempts, i + 1, `attempts after drop ${i + 1}`);
    t.eq(after.accuracy, 100, `accuracy after drop ${i + 1}`);
    t.eq(after.waveDelivered, i + 1, `waveDelivered after drop ${i + 1}`);
    t.eq(after.gearStates[gear], 'delivered', `${gear} marked delivered`);
    t.eq(after.selectedGear, null, 'no gear left selected after a drag');
    t.eq(after.dragging, false, 'drag state cleared after drop');
    t.eq(after.wave, 1, 'still in wave 1 while delivering');
    t.eq(after.wavesCleared, last ? 1 : 0, `wavesCleared after drop ${i + 1}`);
    t.eq(after.transition, last, `transition flag after drop ${i + 1}`);
    t.eq(await rawText(page, '#score'), padScore(expectedScore), `score HUD after drop ${i + 1}`);
    t.eq(await rawText(page, '#bestScore'), '0000', 'best chip is not awarded before the match ends');
    t.eq(await page.locator('#wavePips .pip.is-filled').count(), i + 1, `wave pips filled after drop ${i + 1}`);
    t.eq(await page.evaluate(() => document.body.classList.contains('is-dragging')), false, 'body no longer flagged dragging after drop');

    // Gear card visual state.
    const gu = await gearUI(page, gear);
    t.ok(gu.cls.split(/\s+/).includes('is-delivered'), `${gear} card has is-delivered`);
    t.eq(gu.disabled, 'true', `${gear} card aria-disabled=true once delivered`);
    t.eq(gu.pressed, 'false', `${gear} aria-pressed=false once delivered`);
    t.eq(gu.tabIndex, -1, `${gear} delivered card leaves the tab order`);
    t.eq(gu.label, `${GEAR_META[gear].name} delivered.`, `${gear} aria-label updates`);
    t.eq(gu.cls.split(/\s+/).includes('is-dragging-source'), false, `${gear} no longer marked as dragging source`);

    // Owner card visual state.
    const ou = await ownerUI(page, owner);
    t.ok(ou.cls.split(/\s+/).includes('is-filled'), `owner ${owner} card has is-filled`);
    t.ok(ou.cls.split(/\s+/).includes('just-filled'), `owner ${owner} card plays the just-filled pop`);
    t.eq(ou.status, 'LOCKED IN', `owner ${owner} status LOCKED IN`);
    t.eq(ou.hint, 'DELIVERED +100', `owner ${owner} hint shows +100`);
    t.eq(ou.label, `${owner}. ${GEAR_META[gear].name} delivered.`, `owner ${owner} aria-label updates`);
    t.eq((await page.locator('#owners .owner-card.is-filled').count()), i + 1, `exactly ${i + 1} owners filled after drop ${i + 1}`);

    if (!last) {
      await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[gear].name} → ${owner}` });
    } else {
      await expectToast(t, page, { kind: 'wave', shown: true, title: 'WAVE CLEAR +50', detail: 'Four for four. Wave 2 incoming.' });
      t.ok(await page.locator('.confetti').count() > 0, 'wave clear spawns confetti (reduced motion not requested)');
      t.eq(await rawText(page, '#waveLabel'), '01', 'wave label still 01 during clear transition');
      t.eq(await rawText(page, '#wave'), '01', 'HUD wave still 01 during clear transition');
    }
    await page.clock.runFor(50);
    if (!last) {
      // Live region announces the correct drop (30ms debounce).
      const live = norm(await rawText(page, '#srStatus'));
      t.includes(live, `Correct. ${GEAR_META[gear].name} delivered to ${owner}. Plus 100 points.`, 'live region announces correct drop');
      // Let the toast expire/hide before the next drop's toast assertion? It is replaced by the next toast anyway.
    }
    t.eq((await toastInfo(page)).shown, true, 'toast remains visible at this point');
  }

  // Transition: stays wave 1 briefly, ignores interference, then advances.
  s = await state(page);
  t.eq(s.transition, true, 'state.transition true after fourth correct drop');
  t.eq(s.wave, 1, 'wave is still 1 immediately after the fourth drop');
  await page.clock.runFor(250);
  s = await state(page);
  t.eq(s.transition, true, 'transition still pending at ~300ms after final drop');
  t.eq(s.wave, 1, 'wave still 1 mid-transition');
  t.eq(s.waveDelivered, 4, 'waveDelivered stays 4 mid-transition');
  t.eq(await page.locator('#gearTray .gear-card.is-delivered').count(), 4, 'all four cards remain delivered mid-transition');
  // Rapid clicks during the transition must not score, select or reset anything.
  await clickSelector(t, page, `#gearTray .gear-card[data-gear="${firstOrder[0]}"]`);
  await clickSelector(t, page, `#owners .owner-card[data-owner="${GEAR_TO_OWNER[firstOrder[1]]}"]`);
  s = await state(page);
  t.eq(s.score, 450, 'clicking gear/owner during transition does not change score');
  t.eq(s.attempts, 4, 'clicking an owner during transition does not count as an attempt');
  t.eq(s.selectedGear, null, 'delivered gear cannot be selected during transition');
  t.eq(s.wave, 1, 'clicks during transition do not advance the wave early');
  await page.clock.runFor(180); // total ~480ms after final drop: still before 620ms
  s = await state(page);
  t.eq(s.wave, 1, 'wave is still 1 at ~480ms (<620ms delay)');
  await page.clock.runFor(260); // total ~740ms: transition completed
  s = await state(page);
  t.eq(s.wave, 2, 'wave advances to 2 after the 620ms transition');
  t.eq(s.transition, false, 'transition flag cleared');
  t.eq(s.waveDelivered, 0, 'waveDelivered resets to 0');
  t.eq(s.wavesCleared, 1, 'wavesCleared is 1');
  t.eq(s.score, 450, 'score carries over: 4×100 + 50 = 450');
  t.eq(s.deliveries, 4, 'deliveries still 4');
  t.eq(s.attempts, 4, 'attempts still 4');
  t.eq(s.accuracy, 100, 'accuracy 100%');
  t.eq(s.selectedGear, null, 'selectedGear cleared on advance');
  t.eq(s.dragging, false, 'not dragging after transition');
  t.eq(s.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'all gear states reset to tray');
  t.eq(await page.locator('.gear-ghost').count(), 0, 'no ghost elements remain after transition');
  t.eq(await rawText(page, '#score'), '0450', 'score HUD shows 0450');
  t.eq(await rawText(page, '#wave'), '02', 'wave HUD updates to 02');
  t.eq(await rawText(page, '#waveLabel'), '02', 'wave progress label updates to 02');
  t.eq(await page.locator('#wavePips .pip.is-filled').count(), 0, 'wave pips reset to empty');
  t.eq(await page.locator('#wavePips .pip').count(), 4, 'wave pips still four dots');
  t.eq(s.order.slice().sort(), GEAR_IDS.slice().sort(), 'new tray order is still all four gear ids');
  t.neq(s.order, firstOrder, 'new wave reshuffles the tray (order differs from previous wave)');
  await expectTrayMatchesState(t, page, s, 'wave 2');
  t.eq(await page.locator('#gearTray .gear-card').count(), 4, 'tray re-populated with four cards');
  t.eq(await page.locator('#gearTray .gear-card.is-delivered').count(), 0, 'no delivered cards remain in the fresh tray');
  t.eq(await page.locator('#gearTray .gear-card.is-selected').count(), 0, 'no card is selected in the fresh tray');
  t.eq(await page.locator('#gearTray .gear-card[tabindex="0"]').count(), 4, 'all four fresh cards are focusable');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 0, 'owner cards reset (none filled)');
  t.eq(await page.locator('#owners .owner-card.is-wrong').count(), 0, 'no owner left in wrong state');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 0, 'no owner highlighted without a selection');
  for (const id of OWNER_IDS) {
    const ui = await ownerUI(page, id);
    t.eq(ui.status, 'READY', `owner ${id} reset to READY after wave advance`);
    t.eq(ui.hint, 'DRAG GEAR HERE', `owner ${id} hint reset`);
    t.eq(ui.label, `${id}, owner ${OWNER_IDS.indexOf(id) + 1}. Drop ${GEAR_META[OWNER_TO_GEAR[id]].name} here.`, `owner ${id} aria-label reset`);
    t.ok(!ui.cls.split(/\s+/).includes('is-filled') && !ui.cls.split(/\s+/).includes('just-filled'), `owner ${id} no fill/pop classes`);
  }

  // Wave 2 is immediately playable with the reshuffled order.
  const gear2 = s.order[0];
  await page.clock.runFor(300); // let leftover guard windows elapse
  await dragGearToOwner(t, page, gear2, GEAR_TO_OWNER[gear2], { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  s = await state(page);
  t.eq(s.wave, 2, 'still wave 2 after a wave-2 delivery');
  t.eq(s.score, 550, 'first delivery in wave 2 adds +100 (550)');
  t.eq(s.deliveries, 5, 'deliveries 5 after wave-2 drop');
  t.eq(s.attempts, 5, 'attempts 5 after wave-2 drop');
  t.eq(s.waveDelivered, 1, 'waveDelivered 1 in wave 2');
  t.eq(s.wavesCleared, 1, 'wavesCleared unchanged by a wave-2 drop');
  t.eq(s.gearStates[gear2], 'delivered', 'wave-2 gear delivered');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[gear2].name} → ${GEAR_TO_OWNER[gear2]}` });
  await page.clock.runFor(300);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'no drag ghost left after cleanup');
  await assertClean(t, t.contexts[0]);
});

// ---- 4. Wrong owner drag ---------------------------------------------------
test('Mouse drag to wrong owner: −3s, no score, error toast, owner feedback clears, retry works', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(1000);
  const before = await state(page);
  const gear = before.order[0];
  const gearName = GEAR_META[gear].name;
  const correctOwner = GEAR_TO_OWNER[gear];
  const wrongOwner = OWNER_IDS.find((id) => id !== correctOwner);
  t.ok(before.remainingMs > 58000 && before.remainingMs <= 59030, `clock near 59s before wrong drop (${before.remainingMs})`);

  await dragGearToOwner(t, page, gear, wrongOwner, { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  let after = await state(page);
  t.near(after.remainingMs, before.remainingMs - 3000, 70, `wrong owner deducts exactly 3 seconds (before ${before.remainingMs}, after ${after.remainingMs})`);
  t.eq(await rawText(page, '#timer'), fmtTime(after.remainingMs), 'HUD timer immediately shows the penalised time');
  t.ok(after.remainingMs < before.remainingMs - 2900 && after.remainingMs > before.remainingMs - 3100, 'penalty is ~3000ms, not more or less');
  t.eq(after.score, 0, 'wrong drop awards no score');
  t.eq(after.deliveries, 0, 'wrong drop is not a delivery');
  t.eq(after.attempts, 1, 'wrong drop counts as one attempt');
  t.eq(after.accuracy, 0, 'accuracy 0% after only a miss');
  t.eq(after.waveDelivered, 0, 'waveDelivered unchanged by wrong drop');
  t.eq(after.wave, 1, 'wave unchanged by wrong drop');
  t.eq(after.wavesCleared, 0, 'wavesCleared unchanged');
  t.eq(after.transition, false, 'wrong drop never starts a transition');
  t.eq(after.selectedGear, null, 'no selection after wrong drop');
  t.eq(after.dragging, false, 'dragging cleared after wrong drop');
  t.eq(after.gearStates[gear], 'tray', `${gear} returns to tray state and can be retried`);
  t.eq(after.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'all four gear states still tray');
  t.eq(await rawText(page, '#score'), '0000', 'score HUD still 0000');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 0, 'no owner filled by wrong drop');
  t.eq(await page.locator('#wavePips .pip.is-filled').count(), 0, 'no wave pip filled by wrong drop');

  await expectToast(t, page, {
    kind: 'error', shown: true, plainTitle: 'WRONG OWNER -3s',
    plainDetail: `${gearName} doesn't belong to ${wrongOwner}.`
  });
  const wrongUi = await ownerUI(page, wrongOwner);
  t.ok(wrongUi.cls.split(/\s+/).includes('is-wrong'), `wrong owner ${wrongOwner} gets is-wrong`);
  t.eq(wrongUi.status, 'WRONG', 'wrong owner status shows WRONG');
  t.eq(wrongUi.hint, 'WRONG OWNER', 'wrong owner hint shows WRONG OWNER');
  t.ok(!wrongUi.cls.split(/\s+/).includes('is-filled'), 'wrong owner is not filled');
  t.eq(await page.locator('#owners .owner-card.is-wrong').count(), 1, 'only the wrongly targeted owner flashes');
  const gu = await gearUI(page, gear);
  t.ok(!gu.cls.split(/\s+/).includes('is-delivered') && !gu.cls.split(/\s+/).includes('is-selected'), 'wrong gear card stays undelivered and unselected');
  t.eq(gu.pressed, 'false', 'wrong gear card aria-pressed=false');
  t.eq(gu.tabIndex, 0, 'wrong gear card remains focusable');

  // Live region and timed feedback cleanup.
  await page.clock.runFor(50);
  t.includes(norm(await rawText(page, '#srStatus')), 'Wrong owner.', 'live region announces wrong owner');
  t.includes(norm(await rawText(page, '#srStatus')), 'Three seconds deducted.', 'live region mentions the penalty');
  await page.clock.runFor(600); // ~650ms after drop
  const cleared = await ownerUI(page, wrongOwner);
  t.ok(!cleared.cls.split(/\s+/).includes('is-wrong'), 'is-wrong clears after ~560ms');
  t.eq(cleared.status, 'READY', 'owner status returns to READY after the flash');
  t.eq(cleared.hint, 'DRAG GEAR HERE', 'owner hint returns after the flash');
  after = await state(page);
  t.near(after.remainingMs, before.remainingMs - 3000 - 650, 90, 'clock keeps ticking normally after the wrong drop');
  t.eq((await toastInfo(page)).shown, true, 'error toast still visible at ~650ms');
  await page.clock.runFor(800); // ~1450ms after drop
  t.eq((await toastInfo(page)).shown, false, 'error toast hides after ~1300ms');
  after = await state(page);
  const afterSettle = after.remainingMs;
  t.near(afterSettle, before.remainingMs - 3000 - 1450, 110, 'clock continues ticking after the penalty');
  t.eq(await page.locator('.gear-ghost').count(), 0, 'no ghost left after wrong drop');

  // Retry the same gear on the correct owner.
  await dragGearToOwner(t, page, gear, correctOwner, { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  after = await state(page);
  t.eq(after.score, 100, 'retry on the correct owner scores +100');
  t.eq(after.deliveries, 1, 'retry counts as one delivery');
  t.eq(after.attempts, 2, 'retry is the second attempt');
  t.eq(after.accuracy, 50, 'accuracy is 50% after 1 of 2 attempts');
  t.eq(after.waveDelivered, 1, 'retry advances wave progress');
  t.eq(after.gearStates[gear], 'delivered', 'retried gear is now delivered');
  t.eq(after.wave, 1, 'still wave 1');
  t.near(after.remainingMs, afterSettle, 70, 'a correct drop does not change the clock');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${gearName} → ${correctOwner}` });
  const filled = await ownerUI(page, correctOwner);
  t.ok(filled.cls.split(/\s+/).includes('is-filled') && !filled.cls.split(/\s+/).includes('is-wrong'), 'correct owner is filled and not flagged wrong');
  t.eq(filled.status, 'LOCKED IN', 'correct owner LOCKED IN after retry');
  t.eq(await page.locator('#owners .owner-card.is-wrong').count(), 0, 'wrong-owner flash is gone after the retry');
  const retriedGear = await gearUI(page, gear);
  t.ok(retriedGear.cls.split(/\s+/).includes('is-delivered'), 'retried gear card now delivered');
  t.eq(await rawText(page, '#score'), '0100', 'score HUD shows 0100');
  t.eq(await page.locator('#wavePips .pip.is-filled').count(), 1, 'one wave pip filled after retry');
  await page.clock.runFor(350);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'ghost cleanup complete after retry');
  await assertClean(t, t.contexts[0]);
});

// ---- 5. Tap / click select flow -------------------------------------------
test('Tap-to-select flow: select gear, tap correct owner scores; wrong owner penalises; toggling and no-selection info toast', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(50);
  const order = s.order.slice();
  const [A, B, C, D] = order;
  const gearSel = (id) => `#gearTray .gear-card[data-gear="${id}"]`;
  const ownerSel = (id) => `#owners .owner-card[data-owner="${id}"]`;

  // Select gear A with a real click.
  await clickSelector(t, page, gearSel(A));
  s = await state(page);
  t.eq(s.selectedGear, A, 'clicking a gear card selects it');
  let ga = await gearUI(page, A);
  t.ok(ga.cls.split(/\s+/).includes('is-selected'), 'selected gear card gets is-selected');
  t.eq(ga.pressed, 'true', 'selected gear card aria-pressed=true');
  t.includes(ga.label, 'Selected.', 'selected gear aria-label mentions Selected');
  t.includes(ga.label, 'press Enter to put it back', 'selected gear aria-label explains how to cancel');
  for (const id of OWNER_IDS) {
    const ui = await ownerUI(page, id);
    t.ok(ui.cls.split(/\s+/).includes('is-target'), `owner ${id} highlighted as target while a gear is selected`);
    t.eq(ui.status, 'TAP TO SEND', `owner ${id} status TAP TO SEND`);
    t.eq(ui.hint, 'TAP TO DELIVER', `owner ${id} hint TAP TO DELIVER`);
    t.eq(ui.label, `${id}. Deliver ${GEAR_META[A].name} here.`, `owner ${id} aria-label names selected gear`);
  }
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 4, 'all four owners become targets');
  t.eq(s.attempts, 0, 'selecting alone does not count as an attempt');
  await page.clock.runFor(50);
  t.includes(norm(await rawText(page, '#srStatus')), `${GEAR_META[A].name} selected. Choose its owner.`, 'live region announces selection');

  // Clicking the selected gear again toggles selection off.
  await clickSelector(t, page, gearSel(A));
  s = await state(page);
  t.eq(s.selectedGear, null, 'clicking the selected gear again deselects it');
  ga = await gearUI(page, A);
  t.eq(ga.pressed, 'false', 'deselected gear aria-pressed=false');
  t.ok(!ga.cls.split(/\s+/).includes('is-selected'), 'deselected gear loses is-selected');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 0, 'owners lose target highlight after deselect');
  t.eq((await ownerUI(page, 'niko')).status, 'READY', 'owner status returns to READY after deselect');

  // Selecting gear B while A is selected switches selection.
  await clickSelector(t, page, gearSel(A));
  await clickSelector(t, page, gearSel(B));
  s = await state(page);
  t.eq(s.selectedGear, B, 'clicking another gear switches the selection');
  t.ok(!(await gearUI(page, A)).cls.split(/\s+/).includes('is-selected'), 'previously selected gear is cleared');
  t.ok((await gearUI(page, B)).cls.split(/\s+/).includes('is-selected'), 'newly clicked gear is selected');
  t.eq((await ownerUI(page, 'niko')).label, `niko. Deliver ${GEAR_META[B].name} here.`, 'owner labels follow the new selection');

  // Tapping an owner with nothing selected gives an info toast, no penalty.
  await clickSelector(t, page, gearSel(B)); // deselect
  const preOwner = await state(page);
  await clickSelector(t, page, ownerSel('niko'));
  s = await state(page);
  t.eq(s.selectedGear, null, 'owner click without selection leaves nothing selected');
  t.eq(s.attempts, preOwner.attempts, 'owner click without selection is not an attempt');
  t.eq(s.score, preOwner.score, 'owner click without selection does not change score');
  t.eq(s.remainingMs, preOwner.remainingMs, 'owner click without selection does not penalise the clock');
  t.eq(s.gearStates, preOwner.gearStates, 'owner click without selection leaves gear states untouched');
  await expectToast(t, page, { kind: 'info', shown: true, title: 'PICK UP GEAR FIRST', detail: 'Tap a gear card below, then tap its owner.' });
  t.eq(await page.locator('#owners .owner-card.is-wrong').count(), 0, 'owner click without selection does not flag any owner wrong');
  await page.clock.runFor(1400);
  t.eq((await toastInfo(page)).shown, false, 'info toast hides after ~1350ms');

  // Wrong tap flow: select A, tap wrong owner.
  const wrongA = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[A]);
  await clickSelector(t, page, gearSel(A));
  const beforeWrong = await state(page);
  await clickSelector(t, page, ownerSel(wrongA));
  s = await state(page);
  t.near(s.remainingMs, beforeWrong.remainingMs - 3000, 60, 'tapping a wrong owner deducts 3 seconds');
  t.eq(s.score, 0, 'wrong tap scores nothing');
  t.eq(s.deliveries, 0, 'wrong tap is not a delivery');
  t.eq(s.attempts, 1, 'wrong tap counts as one attempt');
  t.eq(s.accuracy, 0, 'accuracy stays 0%');
  t.eq(s.selectedGear, null, 'wrong tap clears selection');
  t.eq(s.gearStates[A], 'tray', 'wrongly tapped gear stays on the tray');
  t.eq(s.waveDelivered, 0, 'wrong tap gives no wave progress');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 0, 'no owner stays highlighted after wrong tap');
  t.ok((await ownerUI(page, wrongA)).cls.split(/\s+/).includes('is-wrong'), 'wrongly tapped owner gets is-wrong');
  await expectToast(t, page, {
    kind: 'error', shown: true, plainTitle: 'WRONG OWNER -3s',
    plainDetail: `${GEAR_META[A].name} doesn't belong to ${wrongA}.`
  });
  await page.clock.runFor(600);
  t.ok(!(await ownerUI(page, wrongA)).cls.split(/\s+/).includes('is-wrong'), 'wrong-owner flash clears before retry');

  // Retry A by tapping: select then correct owner.
  await clickSelector(t, page, gearSel(A));
  t.eq((await state(page)).selectedGear, A, 're-selecting retried gear A');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 4, 'all four owners become targets again');
  await clickSelector(t, page, ownerSel(GEAR_TO_OWNER[A]));
  s = await state(page);
  t.eq(s.score, 100, 'tapping the correct owner scores +100');
  t.eq(s.deliveries, 1, 'correct tap counts as a delivery');
  t.eq(s.attempts, 2, 'correct tap is the second attempt');
  t.eq(s.accuracy, 50, 'accuracy 50% after 1/2');
  t.eq(s.waveDelivered, 1, 'wave progress 1 after correct tap');
  t.eq(s.selectedGear, null, 'selection cleared after correct tap');
  t.eq(s.gearStates[A], 'delivered', 'tapped gear marked delivered');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 0, 'no targets highlighted after tap delivery');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[A].name} → ${GEAR_TO_OWNER[A]}` });
  const gaDone = await gearUI(page, A);
  t.ok(gaDone.cls.split(/\s+/).includes('is-delivered'), 'gear A card delivered after correct tap');
  t.eq(gaDone.disabled, 'true', 'gear A aria-disabled=true after delivery');
  t.eq(gaDone.tabIndex, -1, 'gear A removed from tab order after delivery');
  const oaDone = await ownerUI(page, GEAR_TO_OWNER[A]);
  t.ok(oaDone.cls.split(/\s+/).includes('is-filled'), 'owner of A filled after correct tap');
  t.eq(oaDone.status, 'LOCKED IN', 'owner of A status LOCKED IN');
  t.eq(oaDone.cls.split(/\s+/).includes('is-target'), false, 'filled owner is not a target');
  await page.clock.runFor(300);

  // Next correct tap: only unfilled owners become targets.
  await clickSelector(t, page, gearSel(B));
  s = await state(page);
  t.eq(s.selectedGear, B, 'gear B selected');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 3, 'only the three unfilled owners become targets');
  t.ok(!(await ownerUI(page, GEAR_TO_OWNER[A])).cls.split(/\s+/).includes('is-target'), 'filled owner is skipped as a target');
  t.eq((await ownerUI(page, GEAR_TO_OWNER[A])).status, 'LOCKED IN', 'filled owner keeps LOCKED IN while another gear is selected');
  t.eq((await ownerUI(page, GEAR_TO_OWNER[B])).status, 'TAP TO SEND', 'open owner status TAP TO SEND while selected');
  t.eq((await ownerUI(page, GEAR_TO_OWNER[B])).label, `${GEAR_TO_OWNER[B]}. Deliver ${GEAR_META[B].name} here.`, 'open owner aria-label names selected gear');
  await clickSelector(t, page, ownerSel(GEAR_TO_OWNER[B]));
  s = await state(page);
  t.eq(s.score, 200, 'second correct tap scores 200 total');
  t.eq(s.deliveries, 2, 'deliveries 2');
  t.eq(s.attempts, 3, 'attempts 3');
  t.eq(s.accuracy, 67, 'accuracy rounds to 67% after 2/3');
  t.eq(s.waveDelivered, 2, 'waveDelivered 2');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 2, 'two owners now filled');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[B].name} → ${GEAR_TO_OWNER[B]}` });
  await page.clock.runFor(300);

  // Complete the wave with tap flow: C then D.
  await clickSelector(t, page, gearSel(C));
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 2, 'only two unfilled owners are targets when C is selected');
  await clickSelector(t, page, ownerSel(GEAR_TO_OWNER[C]));
  s = await state(page);
  t.eq(s.score, 300, 'third correct tap brings score to 300');
  t.eq(s.waveDelivered, 3, 'waveDelivered 3');
  t.eq(s.transition, false, 'no transition until the fourth delivery');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[C].name} → ${GEAR_TO_OWNER[C]}` });
  await page.clock.runFor(300);
  await clickSelector(t, page, gearSel(D));
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 1, 'only one unfilled owner remains a target for the final gear');
  await clickSelector(t, page, ownerSel(GEAR_TO_OWNER[D]));
  s = await state(page);
  t.eq(s.score, 450, 'completing the wave via taps gives 4×100 + 50 = 450');
  t.eq(s.deliveries, 4, 'deliveries 4');
  t.eq(s.attempts, 5, 'attempts 5 (one wrong, four correct)');
  t.eq(s.accuracy, 80, 'accuracy 80% after 4/5');
  t.eq(s.waveDelivered, 4, 'waveDelivered 4');
  t.eq(s.wavesCleared, 1, 'wavesCleared 1');
  t.eq(s.transition, true, 'fourth tap starts the clear transition');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 4, 'all four owners filled at wave clear');
  t.eq(await page.locator('#gearTray .gear-card.is-delivered').count(), 4, 'all four gear cards delivered at wave clear');
  await expectToast(t, page, { kind: 'wave', shown: true, title: 'WAVE CLEAR +50', detail: 'Four for four. Wave 2 incoming.' });
  await page.clock.runFor(740);
  s = await state(page);
  t.eq(s.wave, 2, 'tap flow also advances to wave 2 after the transition');
  t.eq(s.transition, false, 'transition complete after tap wave clear');
  t.eq(s.score, 450, 'score stays 450 after transition');
  t.eq(s.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'tap-cleared wave resets gear to tray');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 0, 'owners reset after tap-cleared wave');
  t.eq(await page.locator('#gearTray .gear-card.is-delivered').count(), 0, 'fresh tray after tap-cleared wave');
  await assertClean(t, t.contexts[0]);
});

// ---- 6. Keyboard-only flow -------------------------------------------------
test('Keyboard-only: Enter selects gear and auto-focuses first open owner; arrow keys move (skipping filled); Enter delivers; full wave clears', async (t) => {
  const { page } = await openPage(t);
  // Brief autofocus lands on the primary Start action.
  await page.clock.runFor(150);
  let a = await activeInfo(page);
  t.eq(a.tag, 'BUTTON', 'brief autofocus is on a button');
  t.eq(a.action, 'start', 'brief autofocus is on START MATCH');
  await page.keyboard.press('Enter');
  await page.clock.runFor(80);
  let s = await state(page);
  t.eq(s.phase, 'playing', 'Enter on the brief Start button starts the match');
  t.eq(s.currentModalMode, null, 'brief dismissed via keyboard');
  t.ok(s.remainingMs < 59980 && s.remainingMs > 59850, `clock ~60s minus elapsed frames after keyboard start (${s.remainingMs})`);
  a = await activeInfo(page);
  t.eq(a.gear, s.order[0], 'keyboard-started match focuses the first tray gear');
  t.ok(a.cls.split(/\s+/).includes('gear-card'), 'focused element is a gear card');
  const firstGear = a.gear;

  // Enter on the focused gear selects it and moves focus into the owners.
  await page.keyboard.press('Enter');
  s = await state(page);
  t.eq(s.selectedGear, firstGear, 'Enter on a focused gear selects it');
  t.eq(s.attempts, 0, 'selecting by keyboard is not an attempt');
  a = await activeInfo(page);
  t.eq(a.owner, 'niko', 'selection auto-focuses the first open owner');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 4, 'all owners highlighted as targets after keyboard selection');

  // Arrow navigation: Right/Down forward, Left/Up backward, wrapping, skipping filled.
  const pressAndOwner = async (key) => { await page.keyboard.press(key); const info = await activeInfo(page); return info.owner; };
  t.eq(await pressAndOwner('ArrowRight'), 'karrigan', 'ArrowRight moves to the next owner');
  t.eq(await pressAndOwner('ArrowDown'), 'im', 'ArrowDown moves to the next owner');
  t.eq(await pressAndOwner('ArrowRight'), 'danking', 'ArrowRight reaches the last owner');
  t.eq(await pressAndOwner('ArrowDown'), 'niko', 'ArrowDown wraps from last to first owner');
  t.eq(await pressAndOwner('ArrowLeft'), 'danking', 'ArrowLeft wraps from first to last owner');
  t.eq(await pressAndOwner('ArrowUp'), 'im', 'ArrowUp moves to the previous owner');
  t.eq(await pressAndOwner('ArrowLeft'), 'karrigan', 'ArrowLeft moves to the previous owner');
  t.eq(await pressAndOwner('ArrowLeft'), 'niko', 'ArrowLeft returns to the first owner');
  t.eq((await state(page)).selectedGear, firstGear, 'arrow navigation does not change the selection');
  t.eq((await state(page)).attempts, 0, 'arrow navigation does not drop anything');
  t.eq(await page.locator('#toast.is-show').count(), 0, 'arrow navigation raises no toast');
  t.eq(s.score, 0, 'no score yet');

  // Pick a wrong owner and deliver with Enter.
  const wrongOwner = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[firstGear]);
  let guard = 0;
  while ((await activeInfo(page)).owner !== wrongOwner && guard < 4) { await page.keyboard.press('ArrowRight'); guard += 1; }
  t.eq((await activeInfo(page)).owner, wrongOwner, `arrow keys can reach wrong owner ${wrongOwner}`);
  const beforeWrong = await state(page);
  await page.keyboard.press('Enter');
  s = await state(page);
  t.eq(s.attempts, 1, 'Enter on an owner delivers the selected gear (attempt counted)');
  t.eq(s.deliveries, 0, 'wrong keyboard drop is not a delivery');
  t.eq(s.score, 0, 'wrong keyboard drop scores nothing');
  t.eq(s.selectedGear, null, 'wrong keyboard drop clears selection');
  t.eq(s.gearStates[firstGear], 'tray', 'wrongly dropped gear stays in tray');
  t.near(s.remainingMs, beforeWrong.remainingMs - 3000, 70, 'wrong keyboard drop deducts 3 seconds');
  t.eq(await rawText(page, '#timer'), fmtTime(s.remainingMs), 'timer HUD reflects keyboard wrong-drop penalty');
  await expectToast(t, page, { kind: 'error', shown: true, plainTitle: 'WRONG OWNER -3s', plainDetail: `${GEAR_META[firstGear].name} doesn't belong to ${wrongOwner}.` });
  await page.clock.runFor(60);
  a = await activeInfo(page);
  t.eq(a.gear, firstGear, 'focus returns to the same gear after a wrong keyboard drop');
  t.ok(a.cls.split(/\s+/).includes('gear-card'), 'focused retry element is a gear card');

  // Retry with keyboard: Enter, navigate to correct owner, Enter.
  let before = await state(page);
  await page.keyboard.press('Enter');
  t.eq((await state(page)).selectedGear, firstGear, 'Enter re-selects the retried gear');
  a = await activeInfo(page);
  t.eq(a.owner, 'niko', 'retry selection auto-focuses first open owner again');
  guard = 0;
  while ((await activeInfo(page)).owner !== GEAR_TO_OWNER[firstGear] && guard < 5) { await page.keyboard.press('ArrowRight'); guard += 1; }
  t.eq((await activeInfo(page)).owner, GEAR_TO_OWNER[firstGear], 'arrow keys reach the correct owner');
  await page.keyboard.press('Enter');
  s = await state(page);
  t.eq(s.score, 100, 'Enter on correct owner scores +100');
  t.eq(s.deliveries, 1, 'correct keyboard drop counts as a delivery');
  t.eq(s.attempts, 2, 'attempts 2 after retry');
  t.eq(s.accuracy, 50, 'accuracy 50% after retry');
  t.eq(s.waveDelivered, 1, 'waveDelivered 1 after retry');
  t.eq(s.gearStates[firstGear], 'delivered', 'first gear delivered via keyboard');
  t.near(s.remainingMs, before.remainingMs, 80, 'correct keyboard drop costs no extra time');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[firstGear].name} → ${GEAR_TO_OWNER[firstGear]}` });
  await page.clock.runFor(60);
  a = await activeInfo(page);
  const remainingAfterFirst = s.order.filter((id) => id !== firstGear);
  t.eq(a.gear, remainingAfterFirst[0], 'focus advances to the first available gear after a correct drop');
  t.ok(!a.cls.split(/\s+/).includes('is-delivered'), 'focused next gear is not a delivered card');

  // Finish the wave purely with the keyboard.
  let cycleChecked = false;
  for (let step = 1; step < 4; step += 1) {
    const beforeStep = await state(page);
    const filledOwners = OWNER_IDS.filter((id) => beforeStep.gearStates[OWNER_TO_GEAR[id]] === 'delivered');
    const openOwners = OWNER_IDS.filter((id) => !filledOwners.includes(id));
    const expectedGear = beforeStep.order.find((id) => beforeStep.gearStates[id] === 'tray');
    a = await activeInfo(page);
    t.eq(a.gear, expectedGear, `step ${step + 1}: focus is on the first undelivered gear in tray order`);
    await page.keyboard.press('Enter');
    s = await state(page);
    t.eq(s.selectedGear, expectedGear, `step ${step + 1}: Enter selects ${expectedGear}`);
    a = await activeInfo(page);
    t.eq(a.owner, openOwners[0], `step ${step + 1}: auto-focus skips filled owners and lands on ${openOwners[0]}`);
    t.ok(!filledOwners.includes(a.owner), 'auto-focused owner is not filled');
    if (!cycleChecked && openOwners.length > 1) {
      // Walk the whole ring: only open owners are visited, wrapping back to start.
      const visited = [];
      for (let i = 0; i < openOwners.length; i += 1) {
        await page.keyboard.press('ArrowRight');
        visited.push((await activeInfo(page)).owner);
      }
      const expectedCycle = openOwners.slice(1).concat(openOwners[0]);
      t.eq(visited, expectedCycle, 'ArrowRight cycles only through the open owners, skipping filled ones');
      await page.keyboard.press('ArrowLeft');
      t.eq((await activeInfo(page)).owner, openOwners[openOwners.length - 1], 'ArrowLeft wraps to the last open owner, skipping filled ones');
      await page.keyboard.press('ArrowRight');
      t.eq((await activeInfo(page)).owner, openOwners[0], 'ArrowRight returns to the first open owner');
      cycleChecked = true;
    }
    guard = 0;
    while ((await activeInfo(page)).owner !== GEAR_TO_OWNER[expectedGear] && guard < 6) { await page.keyboard.press('ArrowRight'); guard += 1; }
    t.eq((await activeInfo(page)).owner, GEAR_TO_OWNER[expectedGear], `step ${step + 1}: reached correct owner ${GEAR_TO_OWNER[expectedGear]}`);
    const isFinal = step === 3;
    await page.keyboard.press('Enter');
    s = await state(page);
    t.eq(s.score, 100 * (step + 1) + (isFinal ? 50 : 0), `step ${step + 1}: score after keyboard delivery`);
    t.eq(s.deliveries, step + 1, `step ${step + 1}: deliveries`);
    t.eq(s.attempts, step + 2, `step ${step + 1}: attempts (includes the one deliberate miss)`);
    t.eq(s.accuracy, Math.round(((step + 1) / (step + 2)) * 100), `step ${step + 1}: accuracy`);
    t.eq(s.waveDelivered, step + 1, `step ${step + 1}: waveDelivered`);
    t.eq(s.selectedGear, null, `step ${step + 1}: selection cleared after delivery`);
    t.eq(s.transition, isFinal, `step ${step + 1}: transition flag`);
    t.eq(s.gearStates[expectedGear], 'delivered', `step ${step + 1}: ${expectedGear} delivered`);
    await page.clock.runFor(60);
    a = await activeInfo(page);
    if (isFinal) {
      t.eq(a.id, 'gameMain', 'after final keyboard delivery focus parks on the main region during transition');
    } else {
      const nextGear = s.order.find((id) => s.gearStates[id] === 'tray');
      t.eq(a.gear, nextGear, `step ${step + 1}: focus moves to the next undelivered gear`);
    }
  }
  s = await state(page);
  t.eq(s.score, 450, 'keyboard-only wave clear scores 450');
  t.eq(s.wavesCleared, 1, 'keyboard-only wave clear counts 1 wave');
  t.eq(s.wave, 1, 'still wave 1 during transition');
  await page.clock.runFor(250);
  s = await state(page);
  t.eq(s.wave, 1, 'transition not finished early (~310ms after final drop)');
  await page.clock.runFor(400);
  s = await state(page);
  t.eq(s.wave, 2, 'keyboard-only play advances to wave 2');
  t.eq(s.transition, false, 'transition complete');
  t.eq(s.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'fresh gear after keyboard wave clear');
  t.eq(s.score, 450, 'score 450 in wave 2');
  a = await activeInfo(page);
  t.eq(a.gear, s.order[0], 'focus moves to the first gear of the new wave');
  t.ok(a.cls.split(/\s+/).includes('gear-card'), 'focused new-wave element is a gear card');
  t.eq(s.selectedGear, null, 'nothing selected in new wave');
  await assertClean(t, t.contexts[0]);
});

// ---- 7. Timer expiry, results, persistence --------------------------------
test('Timer expiry: results dialog with correct stats/rating; new best persisted to localStorage and restored after reload', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(50);
  const wave1 = s.order.slice();
  for (const gear of wave1) await dragGearToOwner(t, page, gear, GEAR_TO_OWNER[gear], { checkStart: false, checkHover: false });
  await page.clock.runFor(750);
  s = await state(page);
  t.eq(s.wave, 2, 'reached wave 2 before stats setup');
  const wave2 = s.order.slice();
  await dragGearToOwner(t, page, wave2[0], GEAR_TO_OWNER[wave2[0]], { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  const missGear = wave2[1];
  const wrong1 = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[missGear] && id !== GEAR_TO_OWNER[wave2[0]]);
  const wrong2 = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[missGear] && id !== wrong1 && id !== GEAR_TO_OWNER[wave2[0]]);
  await dragGearToOwner(t, page, missGear, wrong1, { checkStart: false, checkHover: false });
  await page.clock.runFor(100);
  await dragGearToOwner(t, page, missGear, wrong2, { checkStart: false, checkHover: false });
  s = await state(page);
  t.eq(s.score, 550, 'setup: 5 correct (4 + bonus + 1) = 550');
  t.eq(s.deliveries, 5, 'setup: deliveries 5');
  t.eq(s.attempts, 7, 'setup: attempts 7 (5 correct, 2 wrong)');
  t.eq(s.accuracy, 71, 'setup: accuracy rounds to 71%');
  t.eq(s.wavesCleared, 1, 'setup: 1 wave cleared');
  t.eq(s.wave, 2, 'setup: wave 2');
  t.eq(s.waveDelivered, 1, 'setup: waveDelivered 1');
  t.eq(s.phase, 'playing', 'setup: still playing before expiry');
  t.ok(s.remainingMs > 40000, `setup: plenty of time left (${s.remainingMs}ms)`);
  t.eq(s.bestScore, 0, 'setup: no best score recorded yet');

  // Expire the clock by fast-forwarding past the deadline.
  await page.clock.fastForward(s.remainingMs + 500);
  s = await state(page);
  t.eq(s.phase, 'results', 'timer expiry moves phase to results');
  t.eq(s.currentModalMode, 'result', 'results modal active after expiry');
  t.eq(s.remainingMs, 0, 'remainingMs clamps to 0');
  t.eq(s.score, 550, 'final score preserved as 550');
  t.eq(s.deliveries, 5, 'final deliveries 5');
  t.eq(s.attempts, 7, 'final attempts 7');
  t.eq(s.accuracy, 71, 'final accuracy 71%');
  t.eq(s.wave, 2, 'final wave 2');
  t.eq(s.waveDelivered, 1, 'final waveDelivered 1');
  t.eq(s.wavesCleared, 1, 'final wavesCleared 1');
  t.eq(s.bestScore, 550, 'new best score recorded in state');
  t.eq(s.selectedGear, null, 'selection cleared at results');
  t.eq(s.dragging, false, 'not dragging at results');
  t.eq(s.transition, false, 'no transition at results');
  t.eq(await rawText(page, '#timer'), '00:00.0', 'timer HUD reads 00:00.0 at expiry');
  t.eq(await page.evaluate(() => parseFloat(document.querySelector('#timeFill').style.width) || 0), 0, 'time bar target width is 0% at expiry (inline style; a CSS transition may still be settling)');
  t.eq(await rawText(page, '#score'), '0550', 'score HUD shows 0550');
  t.eq(await rawText(page, '#bestScore'), '0550', 'best chip updates to 0550');
  const ov = await overlayInfo(page);
  t.eq(ov.overlayVisible, true, 'results overlay visible');
  t.eq(ov.modalMode, 'result', 'modal data-mode=result');
  t.eq(ov.modalRole, 'dialog', 'results modal role=dialog');
  t.eq(ov.modalAriaModal, 'true', 'results modal aria-modal=true');
  t.eq(ov.modalLabelledBy, 'modalTitle', 'results aria-labelledby points to modalTitle');
  t.ok(!!ov.titleText, 'results modal has an element with id modalTitle');
  t.eq(ov.mainInert, true, 'background main inert under results');
  t.eq(ov.mainAriaHidden, 'true', 'background main aria-hidden under results');
  t.eq(await page.locator('#dossierBtn').isDisabled(), true, 'Dossier button disabled while results open');

  const heading = norm(await page.locator('#modal .result-heading').innerText());
  t.eq(heading, 'STEADY AIM.', 'rating for 550 is STEADY AIM.');
  t.eq(norm(await rawText(page, '#modal .result-score')), '0550', 'result score box shows 0550');
  t.eq(norm(await rawText(page, '#modal .best-badge')), 'PERSONAL BEST 0550', 'results best badge shows 0550');
  t.eq(await page.locator('#modal .new-best-pill.is-visible').count(), 1, 'NEW BEST pill visible for a new best');
  const bestline = squish(await rawText(page, '#modal .result-bestline'));
  t.eq(bestline, 'PERSONALBEST0550/1WAVECLEARED', 'result best line summarizes best and waves cleared');
  const stats = await page.$$eval('#modal .stat', (nodes) => nodes.map((node) => ({
    label: (node.querySelector('span').textContent || '').replace(/\s+/g, ' ').trim(),
    value: (node.querySelector('strong').textContent || '').replace(/\s+/g, ' ').trim(),
    note: (node.querySelector('small').textContent || '').replace(/\s+/g, ' ').trim()
  })));
  t.eq(stats, [
    { label: 'DELIVERIES', value: '05', note: 'correct drops' },
    { label: 'ACCURACY', value: '71%', note: '7 total attempts' },
    { label: 'WAVE BONUS', value: '+50', note: '1 wave cleared' }
  ], 'results stats: deliveries, accuracy, wave bonus');
  const modalText = norm(await page.locator('#modal').innerText());
  t.includes(modalText, 'MATCH COMPLETE', 'results kicker present');
  t.includes(modalText, '60 SECONDS', 'results mentions 60 seconds');
  t.includes(modalText, 'RUN IT BACK', 'Run It Back button present');
  t.includes(modalText, 'MATCH BRIEF', 'Match Brief button present');
  t.eq(await page.locator('#modal [data-action="restart"]').count(), 1, 'restart action available');
  t.eq(await page.locator('#modal [data-action="brief"]').count(), 1, 'brief action available');
  t.eq(await page.locator('#modal [data-action="resume"]').count(), 0, 'resume action not present on results');

  // Persistence + autofocus + live announcement (advance just a little).
  t.eq(await page.evaluate(() => localStorage.getItem('geardrop.best.v1')), '550', 'best score written to localStorage geardrop.best.v1');
  await page.clock.runFor(100);
  let a = await activeInfo(page);
  t.eq(a.action, 'restart', 'results autofocus lands on RUN IT BACK');
  t.includes(norm(await rawText(page, '#srStatus')), 'Time. Final score 550 points.', 'live region announces final score');
  t.includes(norm(await rawText(page, '#srStatus')), '5 correct deliveries at 71 percent accuracy.', 'live region announces deliveries and accuracy');
  t.includes(norm(await rawText(page, '#srStatus')), 'New personal best.', 'live region announces new personal best');

  // Clock no longer matters at results.
  await page.clock.runFor(5000);
  s = await state(page);
  t.eq(s.phase, 'results', 'phase stays results as time passes');
  t.eq(s.currentModalMode, 'result', 'results dialog stays open');
  t.eq(s.bestScore, 550, 'best score stays 550 at results');
  t.eq(await rawText(page, '#timer'), '00:00.0', 'timer stays 00:00.0 at results');

  // Reload: best score is restored from localStorage and shown on the brief.
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => !!(window.__GEAR_DROP__ && window.__GEAR_DROP__.getState));
  s = await state(page);
  t.eq(s.phase, 'brief', 'reload returns to brief');
  t.eq(s.bestScore, 550, 'best score reloaded from localStorage');
  t.eq(await rawText(page, '#bestScore'), '0550', 'best chip shows 0550 after reload');
  t.eq(norm(await rawText(page, '#modal .best-badge')), 'PERSONAL BEST 0550', 'brief badge shows persisted best 0550 after reload');
  t.eq(await rawText(page, '#score'), '0000', 'score resets to 0000 on reload');
  t.eq(await rawText(page, '#timer'), '01:00.0', 'timer back to 01:00.0 after reload');
  t.eq(await page.evaluate(() => localStorage.getItem('geardrop.best.v1')), '550', 'localStorage still holds 550 after reload');
  await expectExactPairs(t, page, 'brief after reload');
  await page.clock.runFor(120);
  a = await activeInfo(page);
  t.eq(a.action, 'start', 'brief autofocus returns to START MATCH after reload');
  await assertClean(t, t.contexts[0]);
});

// ---- 8. Run It Back / Match Brief -----------------------------------------
test('Run It Back restarts with a full 60s clock and zero score; Match Brief returns to brief; best score survives both', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(50);
  // One correct drop, then let the clock run out.
  const g = s.order[0];
  await dragGearToOwner(t, page, g, GEAR_TO_OWNER[g], { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  await page.clock.runFor(200);
  s = await state(page);
  t.eq(s.score, 100, 'first match scored 100');
  await page.clock.fastForward(s.remainingMs + 500);
  await page.clock.runFor(120);
  s = await state(page);
  t.eq(s.phase, 'results', 'first match ended at results');
  t.eq(s.currentModalMode, 'result', 'first results dialog shown');
  t.eq(s.bestScore, 100, 'first match recorded a best of 100');
  t.eq(norm(await page.locator('#modal .result-heading').innerText()), 'ROOKIE HANDS.', 'score 100 rating is ROOKIE HANDS.');
  t.eq(await page.evaluate(() => localStorage.getItem('geardrop.best.v1')), '100', 'localStorage best is 100');
  t.eq(await page.locator('#modal .new-best-pill.is-visible').count(), 1, 'NEW BEST pill shown for first score');
  t.eq(squish(await rawText(page, '#modal .result-bestline')), 'PERSONALBEST0100/0WAVESCLEARED', 'first result bestline');

  // RUN IT BACK via real mouse click.
  await clickSelector(t, page, '#modal [data-action="restart"]');
  s = await state(page);
  t.eq(s.phase, 'playing', 'RUN IT BACK restarts the match');
  t.eq(s.currentModalMode, null, 'results dialog dismissed by Run It Back');
  t.eq(s.remainingMs, 60000, 'Run It Back gives a full 60000ms clock');
  t.eq(await rawText(page, '#timer'), '01:00.0', 'timer HUD reads 01:00.0 after Run It Back');
  t.eq(await rawText(page, '#score'), '0000', 'score HUD reset to 0000');
  t.eq(await rawText(page, '#wave'), '01', 'wave HUD reset to 01');
  t.eq(await rawText(page, '#waveLabel'), '01', 'wave label reset to 01');
  t.eq(await rawText(page, '#bestScore'), '0100', 'best chip still shows stored best 0100');
  t.eq(s.score, 0, 'score reset to 0');
  t.eq(s.deliveries, 0, 'deliveries reset to 0');
  t.eq(s.attempts, 0, 'attempts reset to 0');
  t.eq(s.accuracy, 0, 'accuracy reset to 0');
  t.eq(s.wave, 1, 'wave reset to 1');
  t.eq(s.waveDelivered, 0, 'waveDelivered reset to 0');
  t.eq(s.wavesCleared, 0, 'wavesCleared reset to 0');
  t.eq(s.transition, false, 'no transition on restart');
  t.eq(s.selectedGear, null, 'nothing selected on restart');
  t.eq(s.dragging, false, 'not dragging on restart');
  t.eq(s.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'all gear tray on restart');
  t.eq(s.bestScore, 100, 'best score kept in memory across restart');
  t.ok(s.order.slice().sort().join(',') === GEAR_IDS.slice().sort().join(','), 'restarted tray is a full permutation');
  const ov = await overlayInfo(page);
  t.eq(ov.overlayHidden, true, 'overlay hidden after Run It Back');
  t.eq(ov.mainInert, false, 'main interactive after Run It Back');
  t.eq(await page.locator('#gearTray .gear-card').count(), 4, 'four fresh gear cards after restart');
  t.eq(await page.locator('#gearTray .gear-card.is-delivered').count(), 0, 'no delivered cards after restart');
  t.eq(await page.locator('#gearTray .gear-card.is-selected').count(), 0, 'no selected cards after restart');
  t.eq(await page.locator('#gearTray .gear-card[tabindex="0"]').count(), 4, 'all gear cards focusable after restart');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 0, 'no owners filled after restart');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 0, 'no targets after restart');
  t.eq(await page.locator('#owners .owner-card.is-wrong').count(), 0, 'no wrong owners after restart');
  for (const id of OWNER_IDS) {
    const ui = await ownerUI(page, id);
    t.eq(ui.status, 'READY', `owner ${id} READY after restart`);
    t.eq(ui.hint, 'DRAG GEAR HERE', `owner ${id} hint after restart`);
  }
  t.eq(await page.locator('#wavePips .pip.is-filled').count(), 0, 'wave pips empty after restart');
  t.eq(await page.locator('.gear-ghost').count(), 0, 'no ghost after restart');
  t.eq(await page.locator('.confetti').count(), 0, 'no leftover confetti after restart');
  t.eq(await page.locator('#toast.is-show').count(), 0, 'no toast visible after restart');
  t.eq(await page.locator('#dossierBtn').isEnabled(), true, 'Dossier enabled again after restart');
  await expectTrayMatchesState(t, page, s, 'restart');
  await expectOwners(t, page, 'restart');

  // The clock runs down again from 60s.
  await page.clock.runFor(1000);
  s = await state(page);
  t.ok(s.remainingMs <= 59030 && s.remainingMs >= 58900, `restarted clock ticks down from 60s (remainingMs=${s.remainingMs})`);
  t.eq(await rawText(page, '#timer'), fmtTime(s.remainingMs), 'restarted timer HUD updates');
  // Let the restarted match expire with zero score.
  await page.clock.fastForward(s.remainingMs + 500);
  await page.clock.runFor(120);
  s = await state(page);
  t.eq(s.phase, 'results', 'second match also expires to results');
  t.eq(s.currentModalMode, 'result', 'second results dialog shown');
  t.eq(s.score, 0, 'second match final score 0');
  t.eq(s.attempts, 0, 'second match attempts 0 (no actions taken)');
  t.eq(s.bestScore, 100, 'higher previous best 100 is preserved after 0-score match');
  t.eq(await page.evaluate(() => localStorage.getItem('geardrop.best.v1')), '100', 'localStorage best still 100');
  t.eq(await rawText(page, '#score'), '0000', 'second result score HUD 0000');
  t.eq(await rawText(page, '#bestScore'), '0100', 'best chip still 0100');
  t.eq(norm(await rawText(page, '#modal .result-score')), '0000', 'second result score box 0000');
  t.eq(norm(await rawText(page, '#modal .best-badge')), 'PERSONAL BEST 0100', 'second result best badge 0100');
  t.eq(await page.locator('#modal .new-best-pill.is-visible').count(), 0, 'NEW BEST pill hidden when score does not beat the best');
  t.eq(norm(await page.locator('#modal .result-heading').innerText()), 'ROOKIE HANDS.', 'zero-score rating is ROOKIE HANDS.');
  t.eq(squish(await rawText(page, '#modal .result-bestline')), 'PERSONALBEST0100/0WAVESCLEARED', 'second result bestline');
  let stats = await page.$$eval('#modal .stat', (nodes) => nodes.map((node) => ({
    label: (node.querySelector('span').textContent || '').replace(/\s+/g, ' ').trim(), value: (node.querySelector('strong').textContent || '').replace(/\s+/g, ' ').trim(), note: (node.querySelector('small').textContent || '').replace(/\s+/g, ' ').trim()
  })));
  t.eq(stats, [
    { label: 'DELIVERIES', value: '00', note: 'correct drops' },
    { label: 'ACCURACY', value: '0%', note: '0 total attempts' },
    { label: 'WAVE BONUS', value: '+0', note: '0 waves cleared' }
  ], 'zero-score results stats');
  await page.clock.runFor(100);

  // MATCH BRIEF via real mouse click.
  await clickSelector(t, page, '#modal [data-action="brief"]');
  s = await state(page);
  t.eq(s.phase, 'brief', 'MATCH BRIEF returns to brief phase');
  t.eq(s.currentModalMode, 'brief', 'brief modal active after Match Brief');
  const ov2 = await overlayInfo(page);
  t.eq(ov2.overlayVisible, true, 'overlay visible on returned brief');
  t.eq(ov2.modalMode, 'brief', 'modal data-mode=brief after Match Brief');
  t.eq(ov2.mainInert, true, 'main inert again on brief');
  t.eq(await rawText(page, '#timer'), '01:00.0', 'timer reset to 01:00.0 on brief');
  t.eq(await rawText(page, '#score'), '0000', 'score HUD 0000 on brief');
  t.eq(await rawText(page, '#wave'), '01', 'wave HUD 01 on brief');
  t.eq(await rawText(page, '#bestScore'), '0100', 'best chip keeps 0100 on brief');
  t.eq(s.score, 0, 'state score 0 on brief');
  t.eq(s.remainingMs, 60000, 'remainingMs 60000 on brief');
  t.eq(s.bestScore, 100, 'bestScore 100 still in state on brief');
  t.eq(norm(await rawText(page, '#modal .best-badge')), 'PERSONAL BEST 0100', 'returned brief shows personal best 0100');
  await expectExactPairs(t, page, 'returned brief');
  t.eq(s.order, BRIEF_ORDER, 'brief tray returns to tutorial order');
  await expectTrayMatchesState(t, page, s, 'returned brief');
  await expectOwners(t, page, 'returned brief');
  t.eq(await page.locator('#dossierBtn').isDisabled(), true, 'Dossier disabled on returned brief');
  await page.clock.runFor(150);
  let a = await activeInfo(page);
  t.eq(a.action, 'start', 'returned brief autofocuses START MATCH');
  await page.clock.runFor(1200);
  s = await state(page);
  t.eq(s.phase, 'brief', 'returned brief is idle (clock not running)');
  t.eq(await rawText(page, '#timer'), '01:00.0', 'returned brief timer stays 01:00.0');

  // Start again from the returned brief.
  await clickSelector(t, page, '#modal [data-action="start"]');
  s = await state(page);
  t.eq(s.phase, 'playing', 'START MATCH works again from the returned brief');
  t.eq(s.remainingMs, 60000, 'fresh match from returned brief has full 60s');
  t.eq(s.score, 0, 'fresh match from returned brief has zero score');
  t.eq(s.bestScore, 100, 'bestScore 100 survives new match');
  t.eq(await rawText(page, '#timer'), '01:00.0', 'timer HUD 01:00.0 on fresh match');
  await page.clock.runFor(120);
  s = await state(page);
  t.ok(s.remainingMs < 60000 && s.remainingMs > 59800, 'clock ticks on the new match from returned brief');
  await assertClean(t, t.contexts[0]);
});

// ---- 9. Higher existing best preserved ------------------------------------
test('Existing higher best score (seeded via localStorage) is shown on brief and preserved through a lower-scoring match + reload', async (t) => {
  const { page } = await openPage(t, { seed: { 'geardrop.best.v1': '1200' } });
  let s = await state(page);
  t.eq(s.bestScore, 1200, 'seeded best score 1200 read at boot');
  t.eq(await rawText(page, '#bestScore'), '1200', 'best chip shows 1200 at boot');
  t.eq(norm(await rawText(page, '#modal .best-badge')), 'PERSONAL BEST 1200', 'brief shows seeded personal best 1200');
  t.eq(await page.evaluate(() => localStorage.getItem('geardrop.best.v1')), '1200', 'seeded localStorage value intact');
  s = await startViaMouse(t, page);
  await page.clock.runFor(50);
  const g1 = s.order[0];
  const g2 = s.order[1];
  await dragGearToOwner(t, page, g1, GEAR_TO_OWNER[g1], { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  await page.clock.runFor(300);
  await dragGearToOwner(t, page, g2, GEAR_TO_OWNER[g2], { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  s = await state(page);
  t.eq(s.score, 200, 'lower-scoring match has 200');
  t.eq(s.bestScore, 1200, 'bestScore stays 1200 during play');
  t.eq(await rawText(page, '#bestScore'), '1200', 'best chip still 1200 during play');
  await page.clock.fastForward(s.remainingMs + 500);
  await page.clock.runFor(120);
  s = await state(page);
  t.eq(s.phase, 'results', 'lower-scoring match expired to results');
  t.eq(s.score, 200, 'final score 200');
  t.eq(s.bestScore, 1200, 'bestScore unchanged at 1200');
  t.eq(await page.evaluate(() => localStorage.getItem('geardrop.best.v1')), '1200', 'localStorage best not overwritten by lower score');
  t.eq(await rawText(page, '#bestScore'), '1200', 'best chip still shows 1200 after a lower-scoring match');
  t.eq(norm(await rawText(page, '#modal .result-score')), '0200', 'result score 0200');
  t.eq(norm(await rawText(page, '#modal .best-badge')), 'PERSONAL BEST 1200', 'results best badge 1200');
  t.eq(await page.locator('#modal .new-best-pill.is-visible').count(), 0, 'NEW BEST pill hidden for lower score');
  t.eq(squish(await rawText(page, '#modal .result-bestline')), 'PERSONALBEST1200/0WAVESCLEARED', 'result bestline shows 1200');
  t.eq(norm(await page.locator('#modal .result-heading').innerText()), 'ROOKIE HANDS.', 'score 200 rating ROOKIE HANDS.');
  await clickSelector(t, page, '#modal [data-action="restart"]');
  s = await state(page);
  t.eq(s.phase, 'playing', 'Run It Back starts another match');
  t.eq(s.remainingMs, 60000, 'new match full clock');
  t.eq(s.score, 0, 'new match score 0');
  t.eq(s.bestScore, 1200, 'bestScore still 1200 in new match');
  t.eq(await rawText(page, '#bestScore'), '1200', 'best chip 1200 in new match');
  t.eq(await rawText(page, '#score'), '0000', 'score HUD reset to 0000');
  // Reload (seed init script re-applies the same seeded value) — brief should show 1200 from storage.
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => !!(window.__GEAR_DROP__ && window.__GEAR_DROP__.getState));
  s = await state(page);
  t.eq(s.phase, 'brief', 'reload returns to brief');
  t.eq(s.bestScore, 1200, 'bestScore 1200 after reload');
  t.eq(norm(await rawText(page, '#modal .best-badge')), 'PERSONAL BEST 1200', 'brief badge shows 1200 after reload');
  t.eq(await page.evaluate(() => localStorage.getItem('geardrop.best.v1')), '1200', 'seeded best remains 1200');
  await assertClean(t, t.contexts[0]);
});

// ---- 10. Pause via Dossier button + Resume --------------------------------
test('Pause via Dossier button freezes the clock (and the transition); Resume button continues from the frozen time', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(1200);
  const before = await state(page);
  t.eq(before.phase, 'playing', 'playing before pause');
  t.ok(before.remainingMs < 59000 && before.remainingMs > 58600, `clock running before pause (${before.remainingMs})`);

  await clickSelector(t, page, '#dossierBtn');
  s = await state(page);
  t.eq(s.phase, 'paused', 'Dossier button pauses the match');
  t.eq(s.currentModalMode, 'paused', 'paused modal active');
  t.ok(s.remainingMs <= before.remainingMs + 60 && s.remainingMs >= before.remainingMs - 80, `paused remaining is the frozen time (before ${before.remainingMs}, paused ${s.remainingMs})`);
  const frozen = s.remainingMs;
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'HUD timer shows the frozen time exactly');
  let ov = await overlayInfo(page);
  t.eq(ov.overlayVisible, true, 'paused overlay visible');
  t.eq(ov.modalMode, 'paused', 'modal data-mode=paused');
  t.eq(ov.modalRole, 'dialog', 'paused modal role=dialog');
  t.eq(ov.modalAriaModal, 'true', 'paused modal aria-modal=true');
  t.eq(ov.mainInert, true, 'background inert while paused');
  t.eq(ov.mainAriaHidden, 'true', 'background aria-hidden while paused');
  t.eq(norm(await rawText(page, '#modal .paused-banner')), `TIMER STOPPED AT ${fmtTime(frozen)}`, 'paused banner shows frozen time');
  t.eq(norm(await rawText(page, '#modal .brief-heading')), 'THE DOSSIER.', 'paused dialog heading is THE DOSSIER.');
  t.includes(norm(await rawText(page, '#modal .modal-kicker')), 'MATCH PAUSED', 'paused kicker present');
  t.includes(norm(await rawText(page, '#modal .best-badge')), 'SCORE 0000', 'paused dialog shows current score');
  t.eq(await page.locator('#modal [data-action="resume"]').count(), 1, 'RESUME MATCH button present');
  t.eq(norm(await rawText(page, '#modal [data-action="resume"]')), 'RESUME MATCH', 'resume button label');
  await expectExactPairs(t, page, 'paused dossier');
  t.eq(await page.locator('#dossierBtn').isDisabled(), true, 'Dossier button disabled while paused');
  await page.clock.runFor(60);
  let a = await activeInfo(page);
  t.eq(a.action, 'resume', 'paused dialog autofocuses RESUME MATCH');

  // Frozen over normal frames and over a huge jump.
  await page.clock.runFor(2500);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused after 2.5s of fake time');
  t.eq(s.remainingMs, frozen, 'remainingMs is exactly frozen after 2.5s');
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer text unchanged after 2.5s paused');
  t.eq(norm(await rawText(page, '#modal .paused-banner')), `TIMER STOPPED AT ${fmtTime(frozen)}`, 'paused banner unchanged after 2.5s');
  await page.clock.fastForward(30000);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused after 30s jump (would have expired if clock ran)');
  t.eq(s.remainingMs, frozen, 'remainingMs still exactly frozen after 30s jump');
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer text still unchanged after 30s jump');
  t.eq(s.currentModalMode, 'paused', 'paused modal still shown after 30s jump');
  t.eq(await page.locator('#modal [data-action="resume"]').count(), 1, 'resume button still present');

  // Resume via real mouse click.
  await clickSelector(t, page, '#modal [data-action="resume"]');
  s = await state(page);
  t.eq(s.phase, 'playing', 'RESUME MATCH resumes the match');
  t.eq(s.currentModalMode, null, 'paused modal dismissed');
  ov = await overlayInfo(page);
  t.eq(ov.overlayHidden, true, 'overlay hidden after Resume');
  t.eq(ov.mainInert, false, 'main interactive after Resume');
  t.eq(await page.locator('#dossierBtn').isEnabled(), true, 'Dossier button enabled again after resume');
  t.eq(s.remainingMs, frozen, 'remainingMs still the frozen value right after resume');
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer text still shows frozen time immediately after resume');
  await page.clock.runFor(2000);
  s = await state(page);
  t.eq(s.phase, 'playing', 'still playing 2s after resume');
  t.near(s.remainingMs, frozen - 2000, 60, 'timer continues from frozen time (paused 32.5s wall-clock was excluded)');
  t.eq(await rawText(page, '#timer'), fmtTime(s.remainingMs), 'timer HUD updates after resume');
  // A wrong drop now still costs exactly 3s (no double deadline / drift).
  const gear = s.order[0];
  const wrongOwner = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[gear]);
  const beforeWrong = s;
  await dragGearToOwner(t, page, gear, wrongOwner, { checkStart: false, checkHover: false });
  s = await state(page);
  t.near(s.remainingMs, beforeWrong.remainingMs - 3000, 70, 'penalty after resume is still exactly 3s');
  t.eq(s.phase, 'playing', 'wrong drop after resume leaves match running');
  t.eq(s.attempts, 1, 'gameplay is live again after resume');
  t.eq(s.score, 0, 'wrong drop after resume scores 0');
  await expectToast(t, page, { kind: 'error', shown: true, plainTitle: 'WRONG OWNER -3s' });
  await page.clock.runFor(300);
  await dragGearToOwner(t, page, gear, GEAR_TO_OWNER[gear], { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  s = await state(page);
  t.eq(s.score, 100, 'correct drop after resume scores +100');
  t.eq(s.deliveries, 1, 'deliveries 1 after resume play');
  await assertClean(t, t.contexts[0]);
});

// ---- 11. Pause via D key; Escape/D resume --------------------------------
test('D key pauses and freezes time; Escape resumes; D pauses again and D resumes; selected gear cleared on pause; play continues afterwards', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(800);
  let before = await state(page);
  await page.keyboard.press('d');
  s = await state(page);
  t.eq(s.phase, 'paused', 'lowercase d pauses the match');
  t.eq(s.currentModalMode, 'paused', 'd opens the paused dossier');
  t.near(s.remainingMs, before.remainingMs, 70, 'remaining time at pause matches running clock');
  let frozen = s.remainingMs;
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer HUD frozen at paused value');
  await page.clock.runFor(60);
  let ov = await overlayInfo(page);
  t.eq(ov.overlayVisible, true, 'paused overlay visible after d');
  t.eq(ov.modalMode, 'paused', 'paused modal data-mode after d');
  let a = await activeInfo(page);
  t.eq(a.action, 'resume', 'paused dialog autofocuses RESUME MATCH after d');
  await page.clock.runFor(1500);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused after 1.5s of fake time following d');
  t.eq(s.remainingMs, frozen, 'remainingMs frozen after d + 1.5s');
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer text frozen after d');

  // Escape resumes.
  await page.keyboard.press('Escape');
  s = await state(page);
  t.eq(s.phase, 'playing', 'Escape resumes from paused dossier');
  t.eq(s.currentModalMode, null, 'Escape closes paused dossier');
  t.eq(s.remainingMs, frozen, 'remainingMs preserved across Escape resume');
  ov = await overlayInfo(page);
  t.eq(ov.overlayHidden, true, 'overlay hidden after Escape resume');
  await page.clock.runFor(1000);
  s = await state(page);
  t.near(s.remainingMs, frozen - 1000, 60, 'clock continues from frozen time after Escape resume');
  t.eq(s.phase, 'playing', 'still playing 1s after Escape resume');
  t.eq(await rawText(page, '#timer'), fmtTime(s.remainingMs), 'timer HUD updates after Escape resume');

  // Uppercase D pauses; lowercase d resumes.
  before = s;
  await page.keyboard.press('D');
  s = await state(page);
  t.eq(s.phase, 'paused', 'uppercase D pauses the match');
  t.eq(s.currentModalMode, 'paused', 'uppercase D opens paused dossier');
  frozen = s.remainingMs;
  t.near(frozen, before.remainingMs, 70, 'frozen time matches running clock after uppercase D');
  await page.clock.runFor(60);
  await page.clock.fastForward(5000);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused after fast-forward following D');
  t.eq(s.remainingMs, frozen, 'remainingMs frozen during D pause');
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer text frozen during D pause');
  await page.keyboard.press('d');
  s = await state(page);
  t.eq(s.phase, 'playing', 'd resumes from paused dossier');
  t.eq(s.currentModalMode, null, 'd closes paused dossier');
  await page.clock.runFor(500);
  s = await state(page);
  t.near(s.remainingMs, frozen - 500, 60, 'clock continues after d resume');
  t.eq(s.phase, 'playing', 'still playing after d resume');
  t.eq(await rawText(page, '#timer'), fmtTime(s.remainingMs), 'timer HUD updates after d resume');

  // Selection is cleared when pausing; Escape resume leaves it cleared.
  const gear = s.order[0];
  await clickSelector(t, page, `#gearTray .gear-card[data-gear="${gear}"]`);
  s = await state(page);
  t.eq(s.selectedGear, gear, 'gear selected before pausing');
  before = s;
  await page.keyboard.press('d');
  s = await state(page);
  t.eq(s.phase, 'paused', 'd pauses while a gear is selected');
  t.eq(s.selectedGear, null, 'pausing clears the selection');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 0, 'no targets highlighted while paused');
  t.eq(await page.locator('#gearTray .gear-card.is-selected').count(), 0, 'no gear card selected while paused');
  t.eq(s.attempts, 0, 'pausing with a selection does not attempt a drop');
  t.near(s.remainingMs, before.remainingMs, 70, 'clock frozen when paused with selection');
  frozen = s.remainingMs;
  await page.clock.runFor(60);
  await page.clock.runFor(1200);
  s = await state(page);
  t.eq(s.remainingMs, frozen, 'frozen time unchanged while paused with selection');
  await page.keyboard.press('Escape');
  s = await state(page);
  t.eq(s.phase, 'playing', 'Escape resumes after paused-with-selection');
  t.eq(s.selectedGear, null, 'selection remains cleared after resume');
  await page.clock.runFor(400);
  s = await state(page);
  t.near(s.remainingMs, frozen - 400, 60, 'clock runs after resuming from paused-with-selection');
  t.eq(s.score, 0, 'score still 0 before post-resume delivery');
  t.eq(s.attempts, 0, 'attempts still 0 before post-resume delivery');

  // Gameplay is functional after the keyboard pause cycles.
  const beforeDrop = s;
  await dragGearToOwner(t, page, gear, GEAR_TO_OWNER[gear], { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  s = await state(page);
  t.eq(s.score, 100, 'correct drag scores +100 after keyboard pause cycles');
  t.eq(s.deliveries, 1, 'deliveries 1 after keyboard pause cycles');
  t.eq(s.attempts, 1, 'attempts 1 after pause cycles');
  t.eq(s.gearStates[gear], 'delivered', 'gear delivered after pause cycles');
  t.near(s.remainingMs, beforeDrop.remainingMs, 70, 'correct drop after pause cycles costs no time');
  await page.clock.runFor(300);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'ghost cleaned up after post-resume drag');
  await assertClean(t, t.contexts[0]);
});

// ---- 12. Visibility auto-pause --------------------------------------------
test('visibilitychange auto-pauses when document becomes hidden, stays paused when visible again, resumes on D; no effect in brief/results', async (t) => {
  const { page } = await openPage(t);
  // Hidden while on brief: nothing should happen.
  await setDocumentHidden(page, true);
  let s = await state(page);
  t.eq(s.phase, 'brief', 'visibility hidden during brief does not start or pause the match');
  t.eq(s.currentModalMode, 'brief', 'brief modal remains the active modal when hidden');
  t.eq((await overlayInfo(page)).modalMode, 'brief', 'overlay still brief while document hidden on brief');
  await setDocumentHidden(page, false);
  s = await state(page);
  t.eq(s.phase, 'brief', 'visible again on brief keeps brief');
  t.eq(await page.evaluate(() => document.hidden), false, 'document.hidden restored to false');

  s = await startViaMouse(t, page);
  await page.clock.runFor(900);
  const before = await state(page);
  t.eq(before.phase, 'playing', 'playing before visibility change');

  // Simulate tab hidden → real visibilitychange event.
  await setDocumentHidden(page, true);
  s = await state(page);
  t.eq(s.phase, 'paused', 'document hidden auto-pauses the playing match');
  t.eq(s.currentModalMode, 'paused', 'paused dossier opens automatically on hidden');
  const frozen = s.remainingMs;
  t.near(frozen, before.remainingMs, 80, 'auto-pause captures the running clock value');
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer HUD shows the auto-paused time');
  await page.clock.runFor(60);
  let ov = await overlayInfo(page);
  t.eq(ov.overlayVisible, true, 'paused overlay visible after auto-pause');
  t.eq(ov.modalMode, 'paused', 'modal data-mode=paused after auto-pause');
  t.eq(norm(await rawText(page, '#modal .paused-banner')), `TIMER STOPPED AT ${fmtTime(frozen)}`, 'paused banner shows the auto-paused time');
  let a = await activeInfo(page);
  t.eq(a.action, 'resume', 'auto-paused dialog autofocuses RESUME MATCH');
  t.eq(await page.locator('#dossierBtn').isDisabled(), true, 'Dossier button disabled while auto-paused');
  await page.clock.runFor(2500);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused 2.5s after auto-pause');
  t.eq(s.remainingMs, frozen, 'remainingMs frozen after auto-pause');
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer text frozen after auto-pause');
  await page.clock.fastForward(15000);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused after 15s hidden jump');
  t.eq(s.remainingMs, frozen, 'remainingMs unchanged after 15s hidden jump');
  t.eq(s.currentModalMode, 'paused', 'paused dialog still open after 15s hidden jump');

  // Becoming visible again must NOT auto-resume (user chooses when to continue).
  await setDocumentHidden(page, false);
  s = await state(page);
  t.eq(s.phase, 'paused', 'becoming visible again does not auto-resume');
  t.eq(s.currentModalMode, 'paused', 'paused dossier stays open when visible again');
  t.eq(s.remainingMs, frozen, 'remainingMs still frozen after visibility restored');
  await page.clock.runFor(500);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused after visibility restored + 0.5s');
  t.eq(s.remainingMs, frozen, 'remainingMs still frozen after visibility restored + 0.5s');
  t.eq((await overlayInfo(page)).overlayVisible, true, 'paused overlay still visible after visibility restored');

  // Resume with D.
  await page.keyboard.press('d');
  s = await state(page);
  t.eq(s.phase, 'playing', 'D resumes the auto-paused match');
  t.eq(s.currentModalMode, null, 'D closes the auto-paused dossier');
  t.eq(s.remainingMs, frozen, 'remainingMs preserved on resume after auto-pause');
  await page.clock.runFor(1000);
  s = await state(page);
  t.eq(s.phase, 'playing', 'playing 1s after resuming auto-pause');
  t.near(s.remainingMs, frozen - 1000, 60, 'clock continues from frozen time after auto-pause resume');
  t.eq(await rawText(page, '#timer'), fmtTime(s.remainingMs), 'timer HUD updates after auto-pause resume');

  // A visible visibilitychange while playing is a no-op.
  await setDocumentHidden(page, false);
  s = await state(page);
  t.eq(s.phase, 'playing', 'visible visibilitychange during play does not pause');
  t.eq(s.currentModalMode, null, 'no modal opens on visible visibilitychange during play');
  const beforeNoop = s.remainingMs;
  await page.clock.runFor(300);
  s = await state(page);
  t.ok(s.remainingMs < beforeNoop, 'clock keeps running after no-op visible event');

  // Hidden, then resume with the Resume button (mouse) this time.
  await setDocumentHidden(page, true);
  s = await state(page);
  t.eq(s.phase, 'paused', 'second hidden event auto-pauses again');
  await page.clock.runFor(60);
  await setDocumentHidden(page, false);
  await page.clock.runFor(200);
  await clickSelector(t, page, '#modal [data-action="resume"]');
  s = await state(page);
  t.eq(s.phase, 'playing', 'RESUME MATCH button resumes after auto-pause');
  await page.clock.runFor(200);
  s = await state(page);
  t.eq(s.phase, 'playing', 'playing after Resume button following auto-pause');

  // Results: visibility and D must not disturb the result dialog.
  await page.clock.fastForward(s.remainingMs + 500);
  await page.clock.runFor(120);
  s = await state(page);
  t.eq(s.phase, 'results', 'match expired after auto-pause cycle');
  t.eq(s.currentModalMode, 'result', 'result dialog active');
  t.eq(s.remainingMs, 0, 'remaining 0 at results');
  await setDocumentHidden(page, true);
  s = await state(page);
  t.eq(s.phase, 'results', 'hidden event during results does not pause/change phase');
  t.eq(s.currentModalMode, 'result', 'result dialog stays active when document hidden');
  t.eq(await page.locator('#modal .result-score').count(), 1, 'result score still rendered when hidden');
  await setDocumentHidden(page, false);
  await page.keyboard.press('d');
  s = await state(page);
  t.eq(s.phase, 'results', 'D key during results does not pause or restart');
  t.eq(s.currentModalMode, 'result', 'D key during results keeps the result dialog');
  t.eq(s.remainingMs, 0, 'remaining still 0 after D at results');
  t.eq(await page.locator('#modal [data-action="restart"]').count(), 1, 'Run It Back still available at results');
  await page.clock.runFor(60);
  a = await activeInfo(page);
  t.eq(a.action, 'restart', 'focus remains on Run It Back after stray keys at results');
  await assertClean(t, t.contexts[0]);
});

// ---- 13. Pause during wave-clear transition -------------------------------
test('Pause during wave-clear transition (Dossier): transition timing freezes, completes once after resume, no double advance', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(50);
  const order = s.order.slice();
  for (const gear of order) await dragGearToOwner(t, page, gear, GEAR_TO_OWNER[gear], { checkStart: false, checkHover: false });
  s = await state(page);
  t.eq(s.transition, true, 'transition active after fourth drop');
  t.eq(s.score, 450, 'score 450 at transition start');
  t.eq(s.wave, 1, 'wave 1 at transition start');
  t.eq(s.wavesCleared, 1, 'wavesCleared 1 at transition start');
  await page.clock.runFor(200);
  s = await state(page);
  t.eq(s.transition, true, 'still in transition 200ms after final drop');
  t.eq(await page.locator('#dossierBtn').isEnabled(), true, 'Dossier button enabled during transition');

  await clickSelector(t, page, '#dossierBtn');
  s = await state(page);
  t.eq(s.phase, 'paused', 'Dossier pauses during the wave-clear transition');
  t.eq(s.currentModalMode, 'paused', 'paused modal shown during transition');
  t.eq(s.transition, true, 'transition remains pending while paused');
  t.eq(s.wave, 1, 'wave still 1 while paused in transition');
  t.eq(s.wavesCleared, 1, 'wavesCleared stays 1 while paused');
  t.eq(s.score, 450, 'score stays 450 while paused');
  t.eq(s.gearStates, { deagle: 'delivered', smoke: 'delivered', ak: 'delivered', scout: 'delivered' }, 'delivered gear stays shown during paused transition');
  const frozen = s.remainingMs;
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer frozen during paused transition');
  await page.clock.runFor(60);
  await page.clock.runFor(3000);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused after 3s in transition pause');
  t.eq(s.transition, true, 'transition still pending after 3s paused');
  t.eq(s.wave, 1, 'no wave advance happens while paused (wave timer cleared)');
  t.eq(s.remainingMs, frozen, 'clock frozen during paused transition');
  await page.clock.fastForward(20000);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused after 20s jump in transition pause');
  t.eq(s.wave, 1, 'no wave advance during 20s paused jump');
  t.eq(s.transition, true, 'transition still pending after 20s paused jump');
  t.eq(s.remainingMs, frozen, 'remaining unchanged after 20s pause');
  t.eq(s.score, 450, 'score unchanged after paused transition wait');

  // Resume — transition should take up only its remaining budget (~420ms).
  await clickSelector(t, page, '#modal [data-action="resume"]');
  s = await state(page);
  t.eq(s.phase, 'playing', 'resume leaves paused state');
  t.eq(s.currentModalMode, null, 'paused modal dismissed on resume');
  t.eq(s.transition, true, 'transition is still pending immediately after resume');
  t.eq(s.wave, 1, 'wave still 1 immediately after resume');
  await page.clock.runFor(100);
  s = await state(page);
  t.eq(s.transition, true, 'transition still pending 100ms after resume');
  t.eq(s.wave, 1, 'wave still 1 100ms after resume');
  t.eq(s.score, 450, 'score unchanged 100ms after resume');
  await page.clock.runFor(250);
  s = await state(page);
  t.eq(s.transition, true, 'transition still pending ~350ms after resume (remaining budget ~420ms)');
  t.eq(s.wave, 1, 'wave still 1 at ~350ms after resume (paused 23s was not counted)');
  await page.clock.runFor(200);
  s = await state(page);
  t.eq(s.wave, 2, 'wave advances to 2 once the remaining transition budget elapses');
  t.eq(s.transition, false, 'transition cleared after resumed completion');
  t.eq(s.wavesCleared, 1, 'wavesCleared counted exactly once');
  t.eq(s.score, 450, 'score still 450 (no double bonus)');
  t.eq(s.waveDelivered, 0, 'waveDelivered reset after resumed advance');
  t.eq(s.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'fresh gear rendered after resumed transition');
  t.eq(s.selectedGear, null, 'nothing selected after resumed transition');
  t.eq(await page.locator('#gearTray .gear-card.is-delivered').count(), 0, 'tray has no delivered cards after resumed advance');
  t.eq(await page.locator('#gearTray .gear-card').count(), 4, 'tray re-populated with four fresh cards');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 0, 'owners reset after resumed advance');
  t.eq(await rawText(page, '#wave'), '02', 'wave HUD 02 after resumed transition');
  t.eq(await rawText(page, '#waveLabel'), '02', 'wave label 02 after resumed transition');
  t.eq(await rawText(page, '#score'), '0450', 'score HUD 0450 after resumed transition');
  t.eq(s.order.slice().sort(), GEAR_IDS.slice().sort(), 'new wave tray is a valid permutation of all four gear ids');
  t.neq(s.order, order, 'resumed wave has a reshuffled order');
  const afterAdvance = s.remainingMs;
  await page.clock.runFor(1500);
  s = await state(page);
  t.eq(s.wave, 2, 'still wave 2 after 1.5s more (no duplicate advance)');
  t.eq(s.wavesCleared, 1, 'wavesCleared still 1 (no duplicate bonus)');
  t.eq(s.score, 450, 'score still 450 after 1.5s more');
  t.near(s.remainingMs, afterAdvance - 1500, 70, 'clock runs normally after resumed transition');
  t.eq(await rawText(page, '#timer'), fmtTime(s.remainingMs), 'timer HUD tracks post-transition time');
  await assertClean(t, t.contexts[0]);
});

// ---- 14. Pause mid-drag ----------------------------------------------------
test('Pressing D mid-drag cancels the drag without a drop; releasing over the owner while paused does nothing; resume allows normal delivery', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(50);
  const gear = s.order[0];
  const owner = GEAR_TO_OWNER[gear];
  const src = page.locator(`#gearTray .gear-card[data-gear="${gear}"]`);
  const dst = page.locator(`#owners .owner-card[data-owner="${owner}"]`);
  const sb = await src.boundingBox();
  const db = await dst.boundingBox();
  const sx = sb.x + sb.width / 2;
  const sy = sb.y + sb.height / 2;
  const tx = db.x + db.width / 2;
  const ty = db.y + db.height / 2;
  const before = await state(page);
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 12, sy - 12, { steps: 3 });
  await page.mouse.move(tx, ty, { steps: 8 });
  let mid = await state(page);
  t.eq(mid.dragging, true, 'real drag active over the correct owner before pause');
  t.eq(await page.locator('.gear-ghost').count(), 1, 'ghost visible during drag before pause');
  t.eq(await page.locator('#owners .owner-card.is-drag-over').count(), 1, 'owner highlighted while hovering before pause');

  // Press D while the mouse button is still held.
  await page.keyboard.press('d');
  s = await state(page);
  t.eq(s.phase, 'paused', 'D pauses while a drag is in progress');
  t.eq(s.currentModalMode, 'paused', 'paused modal shown while drag was in progress');
  t.eq(s.dragging, false, 'drag state cleared by pause');
  t.eq(await page.locator('.gear-ghost').count(), 0, 'ghost removed by pause');
  t.eq(await page.locator('#owners .owner-card.is-drag-over').count(), 0, 'drag-over highlight cleared by pause');
  t.eq(await page.locator('#gearTray .gear-card.is-dragging-source').count(), 0, 'drag-source highlight cleared by pause');
  t.eq(await page.evaluate(() => document.body.classList.contains('is-dragging')), false, 'body dragging class cleared by pause');
  t.eq(await page.evaluate(() => document.body.classList.contains('overlay-open')), true, 'body overlay-open set while paused');
  t.eq(s.score, 0, 'no score granted by the interrupted drag');
  t.eq(s.attempts, 0, 'no attempt counted by the interrupted drag');
  t.eq(s.deliveries, 0, 'no delivery counted by the interrupted drag');
  t.eq(s.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'all gear still in tray after pause mid-drag');
  const frozen = s.remainingMs;
  t.near(frozen, before.remainingMs - 50, 80, 'clock frozen at pause time');
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer HUD frozen during mid-drag pause');

  // Release the still-held mouse button over the (now covered) owner.
  await page.mouse.up();
  await page.clock.runFor(200);
  s = await state(page);
  t.eq(s.phase, 'paused', 'mouse release over the owner does not resume or drop while paused');
  t.eq(s.currentModalMode, 'paused', 'paused dossier remains open after mouse release');
  t.eq(s.attempts, 0, 'release while paused does not attempt a drop');
  t.eq(s.score, 0, 'release while paused does not score');
  t.eq(s.gearStates[gear], 'tray', 'gear remains in tray after release while paused');
  t.eq(s.remainingMs, frozen, 'remainingMs unchanged by mouse release while paused');
  t.eq(await page.locator('.owner-card.is-drag-over').count(), 0, 'no drag-over classes while paused after release');

  // Resume and drag again with the mouse released normally.
  await page.keyboard.press('d');
  s = await state(page);
  t.eq(s.phase, 'playing', 'D resumes after mid-drag pause');
  t.eq(s.currentModalMode, null, 'paused modal dismissed after mid-drag pause');
  await page.clock.runFor(100);
  s = await state(page);
  t.eq(s.phase, 'playing', 'playing after mid-drag pause resume');
  t.near(s.remainingMs, frozen - 100, 60, 'clock continues after mid-drag pause resume');
  await dragGearToOwner(t, page, gear, owner, { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  s = await state(page);
  t.eq(s.score, 100, 'normal drag after resume scores +100');
  t.eq(s.deliveries, 1, 'deliveries 1 after resume');
  t.eq(s.attempts, 1, 'attempts 1 after resume (no phantom attempt from interrupted drag)');
  t.eq(s.gearStates[gear], 'delivered', 'gear delivered after resume');
  t.eq(s.waveDelivered, 1, 'waveDelivered 1 after resume');
  await page.clock.runFor(300);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'no ghost remains after resumed drag');
  await assertClean(t, t.contexts[0]);
});

// ---- 15. Pause near expiry ------------------------------------------------
test('Pause near expiry: huge time jump while paused does not expire the match; it expires shortly after resume', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(57800);
  s = await state(page);
  t.eq(s.phase, 'playing', 'still playing with ~2s left');
  t.ok(s.remainingMs > 1900 && s.remainingMs < 2300, `remaining time is ~2s before pause (${s.remainingMs})`);
  t.eq(await rawText(page, '#timer'), fmtTime(s.remainingMs), 'timer HUD shows low time');
  await page.keyboard.press('d');
  s = await state(page);
  t.eq(s.phase, 'paused', 'D pauses with ~2s left');
  t.eq(s.currentModalMode, 'paused', 'paused modal active near expiry');
  const frozen = s.remainingMs;
  t.ok(frozen > 1800 && frozen < 2300, `frozen remaining ~2s (${frozen})`);
  t.eq(norm(await rawText(page, '#modal .paused-banner')), `TIMER STOPPED AT ${fmtTime(frozen)}`, 'paused banner displays low frozen time');
  await page.clock.runFor(60);
  await page.clock.runFor(10000);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused after 10s jump with low time');
  t.eq(s.remainingMs, frozen, 'remainingMs still frozen with low time');
  t.eq(await rawText(page, '#timer'), fmtTime(frozen), 'timer freeze with low time');
  t.eq(await page.locator('#modal .result-score').count(), 0, 'no results shown while paused');
  await page.clock.fastForward(30000);
  s = await state(page);
  t.eq(s.phase, 'paused', 'still paused after 30s jump with low time');
  t.eq(s.remainingMs, frozen, 'remainingMs unchanged after 30s jump with low time');
  t.eq(s.currentModalMode, 'paused', 'paused modal still active after 30s jump');
  t.eq(s.bestScore, 0, 'best score not touched while paused');

  // Resume: game runs for the remaining budget, then expires.
  await clickSelector(t, page, '#modal [data-action="resume"]');
  s = await state(page);
  t.eq(s.phase, 'playing', 'resume works with low time remaining');
  await page.clock.runFor(Math.max(100, frozen - 800));
  s = await state(page);
  t.eq(s.phase, 'playing', 'still playing ~800ms before expiry after resume');
  t.ok(s.remainingMs > 400 && s.remainingMs <= 1100, `remaining ~800ms before natural expiry (${s.remainingMs})`);
  await page.clock.runFor(1300);
  s = await state(page);
  t.eq(s.phase, 'results', 'match expires after the remaining frozen budget runs out');
  t.eq(s.currentModalMode, 'result', 'results dialog appears after resumed expiry');
  t.eq(s.remainingMs, 0, 'remainingMs 0 at expiry');
  t.eq(s.score, 0, 'final score 0');
  t.eq(await rawText(page, '#timer'), '00:00.0', 'timer HUD 00:00.0 at expiry');
  const ov = await overlayInfo(page);
  t.eq(ov.overlayVisible, true, 'results overlay visible at expiry');
  t.eq(ov.modalMode, 'result', 'results modal mode at expiry');
  t.eq(norm(await page.locator('#modal .result-heading').innerText()), 'ROOKIE HANDS.', 'zero-score result rating');
  await assertClean(t, t.contexts[0]);
});

// ---- 16. Wrong drop timing boundaries --------------------------------------
test('Wrong drop with 4s left leaves ~1s and keeps playing, then expires naturally; wrong drop under 3s left ends the match immediately via the penalty', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(55500);
  s = await state(page);
  t.eq(s.phase, 'playing', 'playing with ~4.5s left');
  t.ok(s.remainingMs > 4300 && s.remainingMs < 4600, `remaining ~4.5s before first wrong drop (${s.remainingMs})`);
  const gear = s.order[0];
  const wrongOwner = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[gear]);
  const before = s;
  await dragGearToOwner(t, page, gear, wrongOwner, { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  s = await state(page);
  t.eq(s.phase, 'playing', 'wrong drop with ~4.5s left does NOT end the match');
  t.eq(s.currentModalMode, null, 'no modal after survivable penalty');
  t.near(s.remainingMs, before.remainingMs - 3000, 70, 'penalty leaves about 1.5s on the clock');
  t.ok(s.remainingMs > 1200 && s.remainingMs < 1600, `remaining is ~1.4s after penalty (${s.remainingMs})`);
  t.eq(s.score, 0, 'score still 0 after survivable wrong drop');
  t.eq(s.attempts, 1, 'attempts 1');
  t.eq(s.deliveries, 0, 'deliveries 0');
  t.eq(s.accuracy, 0, 'accuracy 0%');
  t.eq(s.gearStates[gear], 'tray', 'gear still in tray after survivable wrong drop');
  t.eq(await rawText(page, '#timer'), fmtTime(s.remainingMs), 'timer HUD shows penalised remaining time');
  await expectToast(t, page, { kind: 'error', shown: true, plainTitle: 'WRONG OWNER -3s' });
  await page.clock.runFor(700);
  s = await state(page);
  t.eq(s.phase, 'playing', 'still playing 700ms after the penalty');
  t.ok(s.remainingMs > 450 && s.remainingMs < 1000, `~0.7s left 700ms after penalty (${s.remainingMs})`);
  t.eq(s.score, 0, 'still score 0 while clinging on');
  await page.clock.runFor(1000);
  s = await state(page);
  t.eq(s.phase, 'results', 'natural expiry reaches results shortly after the penalty');
  t.eq(s.currentModalMode, 'result', 'results dialog opened on natural expiry');
  t.eq(s.remainingMs, 0, 'remaining 0 at natural expiry');
  t.eq(s.score, 0, 'final score 0');
  t.eq(s.attempts, 1, 'attempts 1 at results');
  t.eq(s.deliveries, 0, 'deliveries 0 at results');
  t.eq(await rawText(page, '#timer'), '00:00.0', 'timer HUD 00:00.0 at natural expiry');
  t.eq(norm(await page.locator('#modal .result-heading').innerText()), 'ROOKIE HANDS.', 'zero score rating ROOKIE HANDS.');
  let stats = await page.$$eval('#modal .stat', (nodes) => nodes.map((node) => ({
    label: (node.querySelector('span').textContent || '').replace(/\s+/g, ' ').trim(), value: (node.querySelector('strong').textContent || '').replace(/\s+/g, ' ').trim(), note: (node.querySelector('small').textContent || '').replace(/\s+/g, ' ').trim()
  })));
  t.eq(stats, [
    { label: 'DELIVERIES', value: '00', note: 'correct drops' },
    { label: 'ACCURACY', value: '0%', note: '1 total attempt' },
    { label: 'WAVE BONUS', value: '+0', note: '0 waves cleared' }
  ], 'results stats for a single missed attempt (singular "1 total attempt")');
  t.eq(squish(await rawText(page, '#modal .result-bestline')), 'PERSONALBEST0000/0WAVESCLEARED', 'zero-score results bestline');
  t.eq(await page.locator('#modal .new-best-pill.is-visible').count(), 0, 'zero score never earns NEW BEST pill');
  t.eq(await page.evaluate(() => localStorage.getItem('geardrop.best.v1')), null, 'no best-score key written for a zero score');
  t.eq(await page.locator('#toast.is-show').count(), 0, 'toast cleared when results open');

  // Second match: wrong drop when the penalty would take time below zero.
  await clickSelector(t, page, '#modal [data-action="restart"]');
  s = await state(page);
  t.eq(s.phase, 'playing', 'restart for low-time penalty match');
  t.eq(s.remainingMs, 60000, 'second match starts with full clock');
  await page.clock.runFor(50);
  await page.clock.runFor(57200);
  s = await state(page);
  t.eq(s.phase, 'playing', 'second match playing with <3s left');
  t.ok(s.remainingMs > 2400 && s.remainingMs < 2900, `remaining is under 3s before the fatal wrong drop (${s.remainingMs})`);
  const gear2 = s.order[0];
  const wrongOwner2 = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[gear2]);
  const before2 = s;
  await dragGearToOwner(t, page, gear2, wrongOwner2, { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  s = await state(page);
  t.eq(s.phase, 'results', 'wrong drop when penalty exceeds remaining time ends the match immediately');
  t.eq(s.currentModalMode, 'result', 'results dialog appears immediately from the fatal penalty');
  t.eq(s.remainingMs, 0, 'remainingMs clamps to 0 (never negative)');
  t.eq(s.score, 0, 'fatal wrong drop scores nothing');
  t.eq(s.attempts, 1, 'fatal wrong drop counted as 1 attempt');
  t.eq(s.deliveries, 0, 'fatal wrong drop has 0 deliveries');
  t.eq(s.accuracy, 0, 'accuracy 0%');
  t.eq(s.gearStates[gear2], 'tray', 'gear still tray in final state');
  t.eq(s.dragging, false, 'not dragging at immediate results');
  t.eq(s.selectedGear, null, 'nothing selected at immediate results');
  t.eq(s.bestScore, 0, 'no best score for a zero-score match');
  t.eq(await rawText(page, '#timer'), '00:00.0', 'timer HUD clamps to 00:00.0');
  t.eq(await page.evaluate(() => parseFloat(document.querySelector('#timeFill').style.width) || 0), 0, 'time bar target width drains to 0% (inline style; never negative)');
  const ov = await overlayInfo(page);
  t.eq(ov.overlayVisible, true, 'results overlay visible after fatal penalty');
  t.eq(ov.modalMode, 'result', 'results modal mode after fatal penalty');
  t.eq(ov.mainInert, true, 'main inert under immediate results');
  await page.clock.runFor(100);
  let a = await activeInfo(page);
  t.eq(a.action, 'restart', 'results autofocus lands on Run It Back after fatal penalty');
  t.eq(norm(await page.locator('#modal .result-heading').innerText()), 'ROOKIE HANDS.', 'fatal-penalty rating is ROOKIE HANDS.');
  t.eq(norm(await rawText(page, '#modal .result-score')), '0000', 'fatal-penalty result score box 0000');
  t.eq(await page.locator('#modal .new-best-pill.is-visible').count(), 0, 'no NEW BEST pill for fatal zero-score match');
  stats = await page.$$eval('#modal .stat', (nodes) => nodes.map((node) => ({
    label: (node.querySelector('span').textContent || '').replace(/\s+/g, ' ').trim(), value: (node.querySelector('strong').textContent || '').replace(/\s+/g, ' ').trim(), note: (node.querySelector('small').textContent || '').replace(/\s+/g, ' ').trim()
  })));
  t.eq(stats, [
    { label: 'DELIVERIES', value: '00', note: 'correct drops' },
    { label: 'ACCURACY', value: '0%', note: '1 total attempt' },
    { label: 'WAVE BONUS', value: '+0', note: '0 waves cleared' }
  ], 'fatal-penalty results stats');
  t.eq(await page.locator('#toast.is-show').count(), 0, 'error toast dismissed when results open');
  await page.clock.runFor(1500);
  s = await state(page);
  t.eq(s.phase, 'results', 'phase remains results afterwards');
  t.eq(s.remainingMs, 0, 'remainingMs stays 0 at results');
  t.eq(s.bestScore, 0, 'best score still 0');
  t.eq(await page.locator('.gear-ghost').count(), 0, 'no ghost stranded at results');
  await assertClean(t, t.contexts[0]);
});

// ---- 17. Drag cancel / snap-back / Escape / threshold ----------------------
test('Drag release outside any owner and Escape mid-drag snap back with no score/penalty; sub-threshold movement is a select click; Escape clears selection', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(50);
  const order = s.order.slice();
  const gearA = order[0];
  const gearB = order[1];
  const srcA = page.locator(`#gearTray .gear-card[data-gear="${gearA}"]`);
  const sb = await srcA.boundingBox();
  const sx = sb.x + sb.width / 2;
  const sy = sb.y + sb.height / 2;
  const topbar = await page.locator('.topbar').boundingBox();
  const nx = topbar.x + topbar.width / 2;
  const ny = Math.max(10, topbar.y + 10);
  const before = await state(page);

  // Drag to a neutral area (topbar) and release.
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 12, sy - 12, { steps: 3 });
  let mid = await state(page);
  t.eq(mid.dragging, true, 'drag started before moving to neutral area');
  await page.mouse.move(nx, ny, { steps: 10 });
  t.eq(await page.locator('.gear-ghost').count(), 1, 'ghost follows the pointer to the neutral area');
  t.eq(await page.locator('#owners .owner-card.is-drag-over').count(), 0, 'no owner highlighted over neutral area');
  const neutralIsOwner = await page.evaluate(({ x, y }) => {
    const node = document.elementFromPoint(x, y);
    return !!(node && node.closest && node.closest('.owner-card'));
  }, { x: nx, y: ny });
  t.eq(neutralIsOwner, false, 'chosen neutral point is not over an owner card');
  await page.mouse.up();
  s = await state(page);
  t.eq(s.dragging, false, 'dragging false after neutral release');
  t.eq(s.attempts, 0, 'neutral release is not an attempt');
  t.eq(s.deliveries, 0, 'neutral release is not a delivery');
  t.eq(s.score, 0, 'neutral release scores nothing');
  t.eq(s.waveDelivered, 0, 'neutral release gives no wave progress');
  t.eq(s.gearStates[gearA], 'tray', 'gear stays in tray after neutral release');
  t.eq(s.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'all gear still in tray after neutral release');
  t.eq(s.selectedGear, null, 'neutral release does not leave gear selected');
  t.near(s.remainingMs, before.remainingMs - 50, 70, 'neutral release does not penalise the clock');
  t.eq(await page.locator('#owners .owner-card.is-wrong').count(), 0, 'no owner flagged wrong by neutral release');
  t.eq((await toastInfo(page)).shown, false, 'neutral release raises no toast');
  t.eq(await page.evaluate(() => document.body.classList.contains('is-dragging')), false, 'body dragging class removed after neutral release');
  t.eq(await page.locator('#owners .owner-card.is-drag-over').count(), 0, 'no drag-over class after neutral release');
  t.eq(await page.locator('.gear-card.is-dragging-source').count(), 0, 'no dragging-source class after neutral release');
  await page.clock.runFor(400);
  s = await state(page);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'ghost removed after snap-back animation fallback');
  t.eq(s.selectedGear, null, 'snap-back does not turn into a select click');
  t.eq(s.attempts, 0, 'still zero attempts after snap-back settles');
  t.near(s.remainingMs, before.remainingMs - 450, 90, 'no hidden penalty after snap-back settles');
  const guA = await gearUI(page, gearA);
  t.ok(!guA.cls.split(/\s+/).includes('is-delivered') && !guA.cls.split(/\s+/).includes('is-selected'), 'snapped-back gear card is idle and undelivered');
  t.eq((await ownerUI(page, GEAR_TO_OWNER[gearA])).cls.split(/\s+/).includes('is-wrong'), false, 'correct owner not flagged wrong by cancel');

  // Escape mid-drag cancels it; releasing over an owner afterwards does nothing.
  await page.mouse.move(400, 200);
  await page.mouse.move(sx, sy);
  const beforeEsc = await state(page);
  await page.mouse.down();
  await page.mouse.move(sx + 14, sy - 14, { steps: 3 });
  const db = await page.locator(`#owners .owner-card[data-owner="${GEAR_TO_OWNER[gearA]}"]`).boundingBox();
  const ox = db.x + db.width / 2;
  const oy = db.y + db.height / 2;
  await page.mouse.move(ox, oy, { steps: 8 });
  mid = await state(page);
  t.eq(mid.dragging, true, 'second drag active over the owner before Escape');
  t.eq(await page.locator('#owners .owner-card.is-drag-over').count(), 1, 'owner highlighted before Escape');
  await page.keyboard.press('Escape');
  s = await state(page);
  t.eq(s.dragging, false, 'Escape cancels the active drag');
  t.eq(s.attempts, 0, 'Escape cancel is not an attempt');
  t.eq(s.score, 0, 'Escape cancel scores nothing');
  t.eq(s.gearStates[gearA], 'tray', 'gear stays in tray when drag is cancelled by Escape');
  t.eq(await page.locator('#owners .owner-card.is-drag-over').count(), 0, 'drag-over class removed by Escape cancel');
  t.eq(await page.locator('#owners .owner-card.is-wrong').count(), 0, 'no owner flagged wrong by Escape cancel');
  t.eq(await page.evaluate(() => document.body.classList.contains('is-dragging')), false, 'body dragging class removed by Escape cancel');
  t.eq(await page.locator('.gear-card.is-dragging-source').count(), 0, 'dragging-source class removed by Escape cancel');
  await page.clock.runFor(60);
  t.includes(norm(await rawText(page, '#srStatus')), 'Drag cancelled.', 'live region announces Escape drag cancellation');
  // Release the still-held mouse button over the owner.
  await page.mouse.up();
  await page.clock.runFor(50);
  s = await state(page);
  t.eq(s.attempts, 0, 'mouse release over the owner after Escape cancel is not a drop');
  t.eq(s.score, 0, 'no score from the cancelled drag release');
  t.eq(s.gearStates[gearA], 'tray', 'gear still tray after cancelled drag release');
  t.eq(s.selectedGear, null, 'no selection appears from cancelled drag release');
  t.eq((await toastInfo(page)).shown, false, 'no toast appears from cancelled drag release');
  t.near(s.remainingMs, beforeEsc.remainingMs - 60, 80, 'Escape cancel costs no time');
  await page.clock.runFor(400);
  s = await state(page);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'cancelled ghost removed after settle');
  t.near(s.remainingMs, beforeEsc.remainingMs - 500, 110, 'clock only lost normal elapsed time after cancelled drag');

  // Tiny movement below the 6px threshold is a click -> selects gear B.
  const sbB = await page.locator(`#gearTray .gear-card[data-gear="${gearB}"]`).boundingBox();
  const bx = sbB.x + sbB.width / 2;
  const by = sbB.y + sbB.height / 2;
  await page.mouse.move(bx, by);
  await page.mouse.down();
  await page.mouse.move(bx + 3, by + 2, { steps: 1 });
  mid = await state(page);
  t.eq(mid.dragging, false, 'movement under 6px does not start a drag');
  t.eq(await page.locator('.gear-ghost').count(), 0, 'no ghost for sub-threshold movement');
  await page.mouse.up();
  s = await state(page);
  t.eq(s.selectedGear, gearB, 'sub-threshold press-and-release behaves as a click that selects the gear');
  t.eq(s.attempts, 0, 'selecting by tiny click is not an attempt');
  const guB = await gearUI(page, gearB);
  t.ok(guB.cls.split(/\s+/).includes('is-selected') && guB.pressed === 'true', 'gear B shows selected state after tiny click');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 4, 'owners become targets when gear B is selected');

  // Escape while playing clears the selection and returns focus to that gear.
  await page.clock.runFor(60);
  await page.keyboard.press('Escape');
  s = await state(page);
  t.eq(s.selectedGear, null, 'Escape clears an active gear selection');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 0, 'targets cleared with Escape deselection');
  t.eq(await page.locator('#gearTray .gear-card.is-selected').count(), 0, 'no gear card remains selected after Escape');
  t.eq((await gearUI(page, gearB)).pressed, 'false', 'gear B aria-pressed=false after Escape');
  await page.clock.runFor(60);
  let a = await activeInfo(page);
  t.eq(a.gear, gearB, 'Escape deselection restores focus to the previously selected gear');
  t.includes(norm(await rawText(page, '#srStatus')), 'Selection cleared.', 'live region announces Escape deselection');
  // Game still fully usable.
  await dragGearToOwner(t, page, gearA, GEAR_TO_OWNER[gearA], { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  s = await state(page);
  t.eq(s.score, 100, 'normal drag still works after cancel/deselect edge cases');
  t.eq(s.deliveries, 1, 'deliveries 1 after edge cases');
  t.eq(s.attempts, 1, 'attempts 1 after edge cases');
  await page.clock.runFor(300);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'no ghost remains at the end');
  await assertClean(t, t.contexts[0]);
});

// ---- 18. Multiple wrong drops stack ---------------------------------------
test('Multiple wrong drops stack −3s each with no score change; correct drop afterwards leaves the clock unchanged', async (t) => {
  const { page } = await openPage(t);
  let s = await startViaMouse(t, page);
  await page.clock.runFor(500);
  s = await state(page);
  const initial = s;
  const gearA = s.order[0];
  const gearB = s.order[1];
  const wrong1 = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[gearA]);
  const wrong2 = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[gearA] && id !== wrong1) || wrong1;
  let before = s;
  await dragGearToOwner(t, page, gearA, wrong1, { checkStart: false, checkHover: false });
  let after = await state(page);
  t.near(after.remainingMs, before.remainingMs - 3000, 70, 'first wrong drop deducts 3s');
  t.eq(after.attempts, 1, 'attempts 1 after first wrong drop');
  t.eq(after.score, 0, 'score 0 after first wrong drop');
  t.eq(after.gearStates[gearA], 'tray', 'gear A still tray after first wrong drop');
  await page.clock.runFor(200);
  before = await state(page);
  await dragGearToOwner(t, page, gearA, wrong2, { checkStart: false, checkHover: false });
  after = await state(page);
  t.near(after.remainingMs, before.remainingMs - 3000, 70, 'second wrong drop deducts another 3s');
  t.near(after.remainingMs, initial.remainingMs - 6000 - 200, 110, 'two wrong drops cost ~6 seconds total plus elapsed time');
  t.eq(after.attempts, 2, 'attempts 2 after second wrong drop');
  t.eq(after.score, 0, 'score still 0 after two wrong drops');
  t.eq(after.deliveries, 0, 'no deliveries from wrong drops');
  t.eq(after.accuracy, 0, 'accuracy 0% after two misses');
  t.eq(after.waveDelivered, 0, 'waveDelivered still 0 after two misses');
  t.eq(after.wave, 1, 'wave still 1');
  t.eq(after.gearStates[gearA], 'tray', 'gear A still retryable after two misses');
  t.eq(await rawText(page, '#score'), '0000', 'score HUD 0000 after two misses');
  t.eq(await rawText(page, '#timer'), fmtTime(after.remainingMs), 'timer HUD reflects stacked penalties');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 0, 'no owners filled after misses');
  t.eq(after.phase, 'playing', 'still playing after two misses');
  await expectToast(t, page, { kind: 'error', shown: true, plainTitle: 'WRONG OWNER -3s', plainDetail: `${GEAR_META[gearA].name} doesn't belong to ${wrong2}.` });
  t.ok((await ownerUI(page, wrong2)).cls.split(/\s+/).includes('is-wrong'), 'latest wrong owner is flagged');
  await page.clock.runFor(600);
  t.eq(await page.locator('#owners .owner-card.is-wrong').count(), 0, 'all wrong-owner flashes clear after ~560ms');
  const settled = await state(page);
  t.eq(settled.phase, 'playing', 'still playing after two misses and their flashes settling');
  t.eq(settled.score, 0, 'score still 0 after two misses settle');
  t.eq(settled.attempts, 2, 'attempts still 2 after flashes settle');

  // Immediate correct drop (clock paused) must not change time, then score.
  before = settled;
  await dragGearToOwner(t, page, gearA, GEAR_TO_OWNER[gearA], { hoverStatus: 'RELEASE', hoverHint: 'RELEASE TO DELIVER' });
  after = await state(page);
  t.near(after.remainingMs, before.remainingMs, 70, 'correct drop itself does not change the clock (still penalised from misses only)');
  t.eq(after.score, 100, 'correct drop after two misses scores +100');
  t.eq(after.deliveries, 1, 'deliveries 1');
  t.eq(after.attempts, 3, 'attempts 3 (two wrong, one correct)');
  t.eq(after.accuracy, 33, 'accuracy rounds to 33% after 1/3');
  t.eq(after.waveDelivered, 1, 'waveDelivered 1');
  t.eq(after.gearStates[gearA], 'delivered', 'gear A delivered after retry');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[gearA].name} → ${GEAR_TO_OWNER[gearA]}` });
  t.eq(await page.locator('#owners .owner-card.is-wrong').count(), 0, 'wrong flashes cleared by the correct drop');
  await page.clock.runFor(1000);
  after = await state(page);
  t.near(after.remainingMs, before.remainingMs - 1000, 80, 'clock resumes normal 1s-per-second flow after stacked penalties');
  t.eq(after.score, 100, 'score stays 100');
  t.eq(await rawText(page, '#timer'), fmtTime(after.remainingMs), 'timer HUD tracks time after stacked penalties');
  t.eq(gearB, initial.order[1], 'second wave-1 gear reference unchanged');
  await page.clock.runFor(300);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'no ghost remains');
  await assertClean(t, t.contexts[0]);
});

// ---- 19. Mobile touch ------------------------------------------------------
test('Mobile touch 390x844: touch drag correct/wrong, touch tap-to-select, full touch wave clear, no horizontal overflow', async (t) => {
  const { page, context } = await openPage(t, { viewport: { width: 390, height: 844 }, contextOptions: { hasTouch: true, isMobile: true } });
  const cdp = await context.newCDPSession(page);
  t.eq(await page.evaluate(() => 'ontouchstart' in window), true, 'touch-enabled context exposes touch events');
  let m = await measureOverflow(t, page, 'mobile brief', 390);
  t.info('mobileBriefOverflow', m);
  await assertWithinViewportWidth(t, page, '#modal button', 'mobile brief', 390);
  await assertWithinViewportWidth(t, page, '#modal .pair', 'mobile brief', 390);
  await page.clock.runFor(100);

  // Touch-tap START MATCH.
  await touchTap(t, page, '#modal [data-action="start"]');
  await page.clock.runFor(60);
  let s = await state(page);
  t.eq(s.phase, 'playing', 'touchscreen tap on START MATCH starts the match');
  t.eq(s.currentModalMode, null, 'brief dismissed by touch tap');
  t.ok(s.remainingMs <= 60000 && s.remainingMs > 59800, `clock ~60s after touch start (${s.remainingMs})`);
  t.eq(s.score, 0, 'score 0 after touch start');
  t.ok(s.order.slice().sort().join(',') === GEAR_IDS.slice().sort().join(','), 'touch match tray has all four gear ids');
  m = await measureOverflow(t, page, 'mobile playing', 390);
  t.info('mobilePlayingOverflow', m);
  await page.waitForTimeout(250);
  await assertWithinViewportWidth(t, page, '#gearTray .gear-card', 'mobile playing', 390);
  await assertWithinViewportWidth(t, page, '#owners .owner-card', 'mobile playing', 390);
  await assertWithinViewportWidth(t, page, '.topbar .hud-btn', 'mobile playing', 390);
  await assertWithinViewportWidth(t, page, '#timeCell', 'mobile playing', 390);

  const [A, B, C, D] = s.order.slice();
  const gearSel = (id) => `#gearTray .gear-card[data-gear="${id}"]`;
  const ownerSel = (id) => `#owners .owner-card[data-owner="${id}"]`;
  let before;

  // ---- Touch taps first (before any raw CDP touch drag) ----
  // T1: tap C, then tap its correct owner.
  await touchTap(t, page, gearSel(C));
  await page.clock.runFor(50);
  s = await state(page);
  t.eq(s.selectedGear, C, 'touchscreen tap selects gear C');
  t.eq(s.attempts, 0, 'selecting by touch is not an attempt');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 4, 'all four unfilled owners become targets after tapping C');
  t.eq((await gearUI(page, C)).pressed, 'true', 'tapped gear C aria-pressed=true');
  t.ok((await gearUI(page, C)).cls.split(/\s+/).includes('is-selected'), 'tapped gear C gets is-selected');
  t.eq((await ownerUI(page, GEAR_TO_OWNER[C])).status, 'TAP TO SEND', 'open owner status TAP TO SEND on touch selection');
  t.eq((await ownerUI(page, GEAR_TO_OWNER[C])).hint, 'TAP TO DELIVER', 'open owner hint TAP TO DELIVER on touch selection');
  await touchTap(t, page, ownerSel(GEAR_TO_OWNER[C]));
  await page.clock.runFor(50);
  s = await state(page);
  t.eq(s.selectedGear, null, 'tapping the owner clears selection');
  t.eq(s.score, 100, 'touch tap correct owner scores +100');
  t.eq(s.deliveries, 1, 'touch tap counts as a delivery');
  t.eq(s.attempts, 1, 'touch tap counts as first attempt');
  t.eq(s.accuracy, 100, 'accuracy 100% after first touch tap');
  t.eq(s.waveDelivered, 1, 'waveDelivered 1 after touch tap');
  t.eq(s.gearStates[C], 'delivered', 'touch-tapped gear C delivered');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 1, 'one owner filled after touch tap');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 0, 'no targets remain after touch tap delivery');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[C].name} → ${GEAR_TO_OWNER[C]}` });
  await page.clock.runFor(350);

  // T2: tap D, then tap a wrong unfilled owner.
  await touchTap(t, page, gearSel(D));
  await page.clock.runFor(50);
  t.eq((await state(page)).selectedGear, D, 'touchscreen tap selects gear D');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 3, 'the three unfilled owners are targets for D');
  t.ok(!(await ownerUI(page, GEAR_TO_OWNER[C])).cls.split(/\s+/).includes('is-target'), 'filled owner is not a touch target');
  const wrongD = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[D] && id !== GEAR_TO_OWNER[C]);
  t.ok(!!wrongD, 'found an unfilled wrong owner for gear D');
  before = await state(page);
  await touchTap(t, page, ownerSel(wrongD));
  await page.clock.runFor(50);
  s = await state(page);
  t.near(s.remainingMs, before.remainingMs - 3000 - 50, 80, 'wrong touch tap deducts 3 seconds');
  t.eq(s.score, 100, 'wrong touch tap does not change score');
  t.eq(s.attempts, 2, 'wrong touch tap counts as second attempt');
  t.eq(s.deliveries, 1, 'deliveries stays 1');
  t.eq(s.accuracy, 50, 'accuracy 50% after 1/2');
  t.eq(s.waveDelivered, 1, 'waveDelivered unchanged by wrong touch tap');
  t.eq(s.selectedGear, null, 'wrong touch tap clears selection');
  t.eq(s.gearStates[D], 'tray', 'wrongly tapped gear D stays in tray');
  t.eq(s.phase, 'playing', 'still playing after first miss');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 0, 'no targets after wrong touch tap');
  t.ok((await ownerUI(page, wrongD)).cls.split(/\s+/).includes('is-wrong'), 'wrongly tapped owner flashes');
  await expectToast(t, page, { kind: 'error', shown: true, plainTitle: 'WRONG OWNER -3s', plainDetail: `${GEAR_META[D].name} doesn't belong to ${wrongD}.` });
  await page.clock.runFor(350);

  // T3: tap an owner with nothing selected -> info toast only.
  before = await state(page);
  await touchTap(t, page, ownerSel(GEAR_TO_OWNER[D]));
  s = await state(page);
  t.eq(s.attempts, before.attempts, 'touch tap on owner without selection is not an attempt');
  t.eq(s.remainingMs, before.remainingMs, 'touch tap on owner without selection costs no time');
  t.eq(s.score, before.score, 'touch tap on owner without selection keeps score');
  t.eq(s.selectedGear, null, 'still nothing selected after info tap');
  await page.clock.runFor(50);
  await expectToast(t, page, { kind: 'info', shown: true, title: 'PICK UP GEAR FIRST', detail: 'Tap a gear card below, then tap its owner.' });
  await page.clock.runFor(350);

  // T4: tap D again, then its correct owner.
  await touchTap(t, page, gearSel(D));
  await page.clock.runFor(50);
  t.eq((await state(page)).selectedGear, D, 'gear D re-selected by touch after the info tap');
  await touchTap(t, page, ownerSel(GEAR_TO_OWNER[D]));
  await page.clock.runFor(50);
  s = await state(page);
  t.eq(s.score, 200, 'touch tap correct for D brings score to 200');
  t.eq(s.deliveries, 2, 'deliveries 2 after D');
  t.eq(s.attempts, 3, 'attempts 3 after D');
  t.eq(s.accuracy, 67, 'accuracy rounds to 67% after 2/3');
  t.eq(s.waveDelivered, 2, 'waveDelivered 2 after D');
  t.eq(s.gearStates[D], 'delivered', 'gear D delivered by touch tap');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 2, 'two owners filled after D tap');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[D].name} → ${GEAR_TO_OWNER[D]}` });
  await page.clock.runFor(350);

  // T5: tap B, then a wrong unfilled owner.
  await touchTap(t, page, gearSel(B));
  await page.clock.runFor(50);
  t.eq((await state(page)).selectedGear, B, 'touchscreen tap selects gear B');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 2, 'only the two unfilled owners are targets for B');
  const wrongB = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[B] && id !== GEAR_TO_OWNER[C] && id !== GEAR_TO_OWNER[D]);
  t.ok(!!wrongB, 'found a wrong unfilled owner for gear B');
  before = await state(page);
  await touchTap(t, page, ownerSel(wrongB));
  await page.clock.runFor(50);
  s = await state(page);
  t.near(s.remainingMs, before.remainingMs - 3000 - 50, 80, 'second wrong touch tap deducts another 3 seconds');
  t.eq(s.score, 200, 'second wrong touch tap keeps score at 200');
  t.eq(s.attempts, 4, 'second wrong touch tap is fourth attempt');
  t.eq(s.deliveries, 2, 'deliveries stays 2');
  t.eq(s.accuracy, 50, 'accuracy 50% after 2/4');
  t.eq(s.waveDelivered, 2, 'waveDelivered unchanged by second miss');
  t.eq(s.selectedGear, null, 'second wrong touch tap clears selection');
  t.eq(s.gearStates[B], 'tray', 'wrongly tapped gear B stays in tray');
  t.eq(s.phase, 'playing', 'still playing after two minor misses');
  await expectToast(t, page, { kind: 'error', shown: true, plainTitle: 'WRONG OWNER -3s', plainDetail: `${GEAR_META[B].name} doesn't belong to ${wrongB}.` });
  await page.clock.runFor(350);

  // T6: B correct, then A correct for the wave clear (all via touch taps).
  await touchTap(t, page, gearSel(B));
  await page.clock.runFor(50);
  t.eq((await state(page)).selectedGear, B, 'gear B re-selected by touch');
  await touchTap(t, page, ownerSel(GEAR_TO_OWNER[B]));
  await page.clock.runFor(50);
  s = await state(page);
  t.eq(s.score, 300, 'touch tap correct for B brings score to 300');
  t.eq(s.deliveries, 3, 'deliveries 3 after B');
  t.eq(s.attempts, 5, 'attempts 5 after B');
  t.eq(s.accuracy, 60, 'accuracy 60% after 3/5');
  t.eq(s.waveDelivered, 3, 'waveDelivered 3 after B');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[B].name} → ${GEAR_TO_OWNER[B]}` });
  await page.clock.runFor(350);
  await touchTap(t, page, gearSel(A));
  await page.clock.runFor(50);
  t.eq((await state(page)).selectedGear, A, 'gear A selected by touch for the final delivery');
  t.eq(await page.locator('#owners .owner-card.is-target').count(), 1, 'only the last unfilled owner is a target');
  t.ok(!(await ownerUI(page, GEAR_TO_OWNER[B])).cls.split(/\s+/).includes('is-target'), 'the filled owner of B is skipped as a touch target');
  await touchTap(t, page, ownerSel(GEAR_TO_OWNER[A]));
  await page.clock.runFor(50);
  s = await state(page);
  t.eq(s.score, 450, 'full touch tap wave clear scores 4×100 + 50 = 450');
  t.eq(s.deliveries, 4, 'deliveries 4 after touch wave clear');
  t.eq(s.attempts, 6, 'attempts 6 after touch wave clear (2 misses, 4 correct)');
  t.eq(s.accuracy, 67, 'accuracy 67% after 4/6');
  t.eq(s.waveDelivered, 4, 'waveDelivered 4 at wave clear');
  t.eq(s.wavesCleared, 1, 'wavesCleared 1 at wave clear');
  t.eq(s.transition, true, 'touch wave clear starts transition');
  t.eq(s.wave, 1, 'wave still 1 during transition');
  t.eq(await page.locator('#gearTray .gear-card.is-delivered').count(), 4, 'all four cards delivered on touch wave clear');
  await expectToast(t, page, { kind: 'wave', shown: true, title: 'WAVE CLEAR +50', detail: 'Four for four. Wave 2 incoming.' });
  await page.clock.runFor(720);
  s = await state(page);
  t.eq(s.wave, 2, 'touch wave clear advances to wave 2');
  t.eq(s.transition, false, 'transition complete after touch wave clear');
  t.eq(s.score, 450, 'score 450 retained into wave 2');
  t.eq(s.waveDelivered, 0, 'waveDelivered reset in wave 2');
  t.eq(s.gearStates, { deagle: 'tray', smoke: 'tray', ak: 'tray', scout: 'tray' }, 'fresh tray after touch wave clear');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 0, 'owners reset after touch wave clear');
  t.eq(await page.locator('#gearTray .gear-card').count(), 4, 'four fresh cards after touch wave clear');
  await page.waitForTimeout(250);

  // ---- CDP touch drags in wave 2 (real touch move sequences) ----
  const [A2, B2] = s.order.slice();
  const scrollBefore = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
  await touchDragGear(t, page, cdp, A2, GEAR_TO_OWNER[A2], {
    midDrag: async () => {
      const mid = await page.evaluate((ownerId) => {
        const st = window.__GEAR_DROP__.getState();
        const card = document.querySelector(`.owner-card[data-owner="${ownerId}"]`);
        return {
          dragging: st.dragging,
          ghosts: document.querySelectorAll('.gear-ghost').length,
          over: Array.from(document.querySelectorAll('#owners .owner-card.is-drag-over')).map((n) => n.dataset.owner),
          status: card.querySelector('.owner-status-text').textContent,
          hint: card.querySelector('.owner-hint-text').textContent,
          scrollX: window.scrollX,
          scrollY: window.scrollY
        };
      }, GEAR_TO_OWNER[A2]);
      t.eq(mid.dragging, true, 'CDP touch drag starts a game drag');
      t.eq(mid.ghosts, 1, 'touch drag shows one ghost');
      t.eq(mid.over, [GEAR_TO_OWNER[A2]], 'touch drag highlights the hovered owner');
      t.eq(mid.status, 'RELEASE', 'touch drag hover status is RELEASE');
      t.eq(mid.hint, 'RELEASE TO DELIVER', 'touch drag hover hint is RELEASE TO DELIVER');
      t.eq(mid.scrollX, scrollBefore.x, 'touch drag does not scroll horizontally');
      t.eq(mid.scrollY, scrollBefore.y, 'touch drag does not scroll the page vertically (touch-action held)');
    }
  });
  s = await state(page);
  t.eq(s.score, 550, 'touch drag to correct owner scores +100 (wave 2 total 550)');
  t.eq(s.deliveries, 5, 'touch drag counts as a delivery (5)');
  t.eq(s.attempts, 7, 'touch drag counts as an attempt (7)');
  t.eq(s.accuracy, 71, 'accuracy rounds to 71% after 5/7');
  t.eq(s.wave, 2, 'still wave 2 after first wave-2 touch drag');
  t.eq(s.waveDelivered, 1, 'waveDelivered 1 after wave-2 touch drag');
  t.eq(s.gearStates[A2], 'delivered', 'touch-dragged gear delivered');
  t.eq(s.selectedGear, null, 'touch drag leaves no selection');
  t.eq(s.dragging, false, 'touch drag clears dragging state');
  t.eq(await page.evaluate(() => window.scrollX), 0, 'no horizontal scroll after touch drag');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[A2].name} → ${GEAR_TO_OWNER[A2]}` });
  await page.clock.runFor(350);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'touch drag ghost removed after settle');

  // Touch drag to a wrong (unfilled) owner.
  const wrongB2 = OWNER_IDS.find((id) => id !== GEAR_TO_OWNER[B2] && id !== GEAR_TO_OWNER[A2]);
  t.ok(!!wrongB2, 'found an unfilled wrong owner for wave-2 touch drag');
  before = await state(page);
  await touchDragGear(t, page, cdp, B2, wrongB2, {
    midDrag: async () => {
      const mid = await page.evaluate((ownerId) => {
        const card = document.querySelector(`.owner-card[data-owner="${ownerId}"]`);
        return { status: card.querySelector('.owner-status-text').textContent, hint: card.querySelector('.owner-hint-text').textContent };
      }, wrongB2);
      t.eq(mid.status, 'RELEASE', 'wrong touch drag still highlights the unfilled owner for release');
      t.eq(mid.hint, 'RELEASE TO DELIVER', 'wrong touch drag hint RELEASE TO DELIVER');
    }
  });
  s = await state(page);
  t.near(s.remainingMs, before.remainingMs - 3000, 70, 'touch drag to wrong owner deducts 3 seconds');
  t.eq(s.score, 550, 'wrong touch drag leaves score at 550');
  t.eq(s.deliveries, 5, 'wrong touch drag adds no delivery');
  t.eq(s.attempts, 8, 'wrong touch drag counts as eighth attempt');
  t.eq(s.accuracy, 63, 'accuracy rounds to 63% after 5/8');
  t.eq(s.waveDelivered, 1, 'waveDelivered unchanged by touch miss');
  t.eq(s.gearStates[B2], 'tray', 'wrongly touch-dragged gear stays in tray');
  t.eq(s.selectedGear, null, 'wrong touch drag leaves nothing selected');
  t.eq(s.phase, 'playing', 'still playing after touch drag miss');
  t.eq(s.dragging, false, 'dragging cleared after wrong touch drag');
  t.eq(await rawText(page, '#timer'), fmtTime(s.remainingMs), 'timer HUD reflects touch-drag penalty');
  await expectToast(t, page, { kind: 'error', shown: true, plainTitle: 'WRONG OWNER -3s', plainDetail: `${GEAR_META[B2].name} doesn't belong to ${wrongB2}.` });
  t.ok((await ownerUI(page, wrongB2)).cls.split(/\s+/).includes('is-wrong'), 'wrong owner flashes after wrong touch drag');
  await page.clock.runFor(350);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'ghost cleaned after wrong touch drag');

  // Retry B2 by touch drag to its correct owner.
  before = await state(page);
  await touchDragGear(t, page, cdp, B2, GEAR_TO_OWNER[B2], {
    midDrag: async () => {
      const mid = await page.evaluate((ownerId) => {
        const card = document.querySelector(`.owner-card[data-owner="${ownerId}"]`);
        return { status: card.querySelector('.owner-status-text').textContent };
      }, GEAR_TO_OWNER[B2]);
      t.eq(mid.status, 'RELEASE', 'retry touch drag highlights the correct owner for release');
    }
  });
  s = await state(page);
  t.eq(s.score, 650, 'touch drag retry on the correct owner scores +100 (650)');
  t.eq(s.deliveries, 6, 'deliveries 6 after touch drag retry');
  t.eq(s.attempts, 9, 'attempts 9 after touch drag retry');
  t.eq(s.accuracy, 67, 'accuracy rounds to 67% after 6/9');
  t.eq(s.waveDelivered, 2, 'waveDelivered 2 after touch drag retry');
  t.eq(s.gearStates[B2], 'delivered', 'touch drag retry delivered the gear');
  t.eq(s.wave, 2, 'still wave 2 after retry');
  t.eq(s.phase, 'playing', 'still playing after retry');
  t.eq(await rawText(page, '#score'), '0650', 'score HUD shows 0650 after touch retry');
  t.eq(await page.locator('#owners .owner-card.is-filled').count(), 2, 'two owners filled in wave 2');
  t.eq(await page.locator('#owners .owner-card.is-wrong').count(), 0, 'wrong flash cleared by the correct touch retry');
  await expectToast(t, page, { kind: 'success', shown: true, title: 'CLUTCH DROP +100', detail: `${GEAR_META[B2].name} → ${GEAR_TO_OWNER[B2]}` });
  await page.clock.runFor(350);
  t.eq(await page.locator('.gear-ghost').count(), 0, 'ghost cleaned after touch retry');

  await page.waitForTimeout(200);
  m = await measureOverflow(t, page, 'mobile wave 2', 390);
  t.info('mobileWave2Overflow', m);
  await assertWithinViewportWidth(t, page, '#gearTray .gear-card', 'mobile wave 2', 390);
  await assertWithinViewportWidth(t, page, '#owners .owner-card', 'mobile wave 2', 390);
  await page.clock.runFor(50);
  await touchTap(t, page, '#dossierBtn');
  await page.clock.runFor(100);
  s = await state(page);
  t.eq(s.phase, 'paused', 'Dossier button pauses on touch viewport');
  m = await measureOverflow(t, page, 'mobile paused', 390);
  t.info('mobilePausedOverflow', m);
  await assertWithinViewportWidth(t, page, '#modal', 'mobile paused', 390);
  await assertWithinViewportWidth(t, page, '#modal button', 'mobile paused', 390);
  await assertClean(t, t.contexts[0]);
});

// ---- 20. Viewports / overflow / clean console ------------------------------
test('No horizontal scroll or off-screen overflow at 1440x900, 1366x768 and 390x844 (brief, playing, paused, results) and no console/page errors', async (t) => {
  const viewports = [
    { width: 1440, height: 900, mobile: false },
    { width: 1366, height: 768, mobile: false },
    { width: 390, height: 844, mobile: true }
  ];
  const summary = [];
  for (const vp of viewports) {
    const label = `${vp.width}x${vp.height}`;
    const ctx = await openPage(t, {
      viewport: { width: vp.width, height: vp.height },
      contextOptions: vp.mobile ? { hasTouch: true, isMobile: true } : {}
    });
    const page = ctx.page;
    await page.waitForTimeout(250);
    await page.clock.runFor(100);
    // Brief
    let m = await measureOverflow(t, page, `${label} brief`, vp.width);
    await assertWithinViewportWidth(t, page, '#modal', `${label} brief`, vp.width);
    await assertWithinViewportWidth(t, page, '#modal button', `${label} brief`, vp.width);
    t.eq(await rawText(page, '#timer'), '01:00.0', `${label}: brief timer 01:00.0`);
    summary.push({ viewport: label, brief: m });

    // Playing
    await page.locator('#modal [data-action="start"]').click();
    await page.clock.runFor(120);
    await page.waitForTimeout(350);
    let s = await state(page);
    t.eq(s.phase, 'playing', `${label}: playing after Start click`);
    t.eq(s.currentModalMode, null, `${label}: no modal while playing`);
    m = await measureOverflow(t, page, `${label} playing`, vp.width);
    await assertWithinViewportWidth(t, page, '#gearTray .gear-card', `${label} playing`, vp.width);
    await assertWithinViewportWidth(t, page, '#owners .owner-card', `${label} playing`, vp.width);
    await assertWithinViewportWidth(t, page, '.topbar .hud-btn', `${label} playing`, vp.width);
    await assertWithinViewportWidth(t, page, '#timeCell', `${label} playing`, vp.width);
    // Vertical page scroll is allowed, horizontal must stay zero even after vertical scrolling.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.evaluate(() => window.scrollTo(9999, window.scrollY));
    t.eq(await page.evaluate(() => window.scrollX), 0, `${label} playing: scrollX stays 0 after scrolling to bottom and pushing right`);
    await page.evaluate(() => window.scrollTo(0, 0));
    summary[summary.length - 1].playing = m;

    // Paused
    await page.locator('#dossierBtn').click();
    await page.clock.runFor(120);
    await page.waitForTimeout(300);
    s = await state(page);
    t.eq(s.phase, 'paused', `${label}: paused via Dossier`);
    m = await measureOverflow(t, page, `${label} paused`, vp.width);
    await assertWithinViewportWidth(t, page, '#modal', `${label} paused`, vp.width);
    await assertWithinViewportWidth(t, page, '#modal button', `${label} paused`, vp.width);
    await assertWithinViewportWidth(t, page, '#modal .pair', `${label} paused`, vp.width);
    summary[summary.length - 1].paused = m;

    // Resume and run out the clock.
    await page.locator('#modal [data-action="resume"]').click();
    await page.clock.runFor(120);
    s = await state(page);
    t.eq(s.phase, 'playing', `${label}: resumed from Dossier`);
    await page.clock.fastForward(s.remainingMs + 500);
    await page.clock.runFor(150);
    await page.waitForTimeout(300);
    s = await state(page);
    t.eq(s.phase, 'results', `${label}: clock expiry reaches results`);
    t.eq(s.currentModalMode, 'result', `${label}: results modal shown`);
    m = await measureOverflow(t, page, `${label} results`, vp.width);
    await assertWithinViewportWidth(t, page, '#modal', `${label} results`, vp.width);
    await assertWithinViewportWidth(t, page, '#modal button', `${label} results`, vp.width);
    await assertWithinViewportWidth(t, page, '#modal .stat', `${label} results`, vp.width);
    const modalBox = await page.locator('#modal').boundingBox();
    t.ok(modalBox && modalBox.x >= -1 && modalBox.x + modalBox.width <= vp.width + 1, `${label} results: modal box fits within viewport width (x=${modalBox && modalBox.x.toFixed(1)}, right=${modalBox && (modalBox.x + modalBox.width).toFixed(1)})`);
    // Overlay itself never wider than the viewport.
    const overlayBox = await page.locator('#overlay').boundingBox();
    t.ok(overlayBox && overlayBox.x >= -1 && overlayBox.width <= vp.width + 1, `${label} results: overlay fits within viewport width`);
    summary[summary.length - 1].results = m;

    // Console / page errors for this viewport are checked here explicitly so a
    // failure names the viewport (the harness also runs assertClean per test).
    t.eq(ctx.logs.pageErrors, [], `${label}: no uncaught page errors during brief/playing/paused/results`);
    t.eq(ctx.logs.consoleErrors, [], `${label}: no console errors during brief/playing/paused/results`);
    t.eq(ctx.logs.failedRequests, [], `${label}: no failed network requests`);
    t.eq(ctx.logs.badResponses, [], `${label}: no HTTP 4xx/5xx responses`);
    t.info(`${label}`, { overflow: summary[summary.length - 1], consoleErrors: ctx.logs.consoleErrors.slice(), pageErrors: ctx.logs.pageErrors.slice() });
  }
  t.info('viewportsChecked', summary);
});

// ===========================================================================
// Runner
// ===========================================================================
async function runAttempt(def) {
  const t = makeT(def.name);
  activeT = t;
  let error = null;
  try {
    await withTimeout(def.fn(t), def.timeoutMs, def.name);
    for (const ctx of t.contexts) await assertClean(t, ctx);
  } catch (err) {
    error = err;
  }
  if (error) {
    // Capture a screenshot + state snapshot from every open context before closing.
    for (let i = 0; i < t.contexts.length; i += 1) {
      const ctx = t.contexts[i];
      try {
        await ctx.page.screenshot({ path: path.join(ARTIFACTS_DIR, `${slugify(def.name)}${i ? `-ctx${i}` : ''}.png`), timeout: 5000, animations: 'disabled', caret: 'hide' });
      } catch (_) { /* page may be gone */ }
      try { t.details[`state_at_failure_ctx${i}`] = await state(ctx.page); } catch (_) { /* ignore */ }
      t.details[`logs_at_failure_ctx${i}`] = ctx.logs;
    }
  }
  for (const ctx of t.contexts) {
    try { await ctx.context.close(); } catch (_) { /* ignore */ }
  }
  return { t, error };
}

async function main() {
  const startedAt = new Date();
  const only = process.env.QA_ONLY ? new RegExp(process.env.QA_ONLY, 'i') : null;
  const selected = tests.filter((def) => !only || only.test(def.name));
  const extraRetries = Math.max(0, Number(process.env.QA_RETRIES) || 0);
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  // Remove stale failure screenshots from earlier runs so artifacts map to this run.
  for (const file of fs.readdirSync(ARTIFACTS_DIR)) {
    if (file.endsWith('.png')) { try { fs.unlinkSync(path.join(ARTIFACTS_DIR, file)); } catch (_) { /* ignore */ } }
  }
  console.log(`\nGear Drop smoke suite — ${selected.length} tests`);
  console.log(`Target: ${BASE_URL}`);
  console.log(`Chrome: ${CHROME_PATH}`);
  console.log(`Fake clock epoch: ${FAKE_EPOCH.toISOString()} (installed before navigation, paused before interactions)\n`);

  browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: !process.env.QA_HEADFUL,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-default-apps', '--disable-sync', '--no-first-run', '--mute-audio']
  });
  let totalChecks = 0;
  for (let index = 0; index < selected.length; index += 1) {
    const def = selected[index];
    const started = Date.now();
    let attempt = 0;
    let outcome = null;
    let maxAttempts = 1 + extraRetries;
    while (attempt < maxAttempts) {
      attempt += 1;
      outcome = await runAttempt(def);
      if (!outcome.error) break;
      const message = String(outcome.error && outcome.error.message ? outcome.error.message : outcome.error);
      if (attempt < maxAttempts || (attempt === 1 && TRANSIENT_RE.test(message) && attempt < maxAttempts + 1)) {
        if (TRANSIENT_RE.test(message) && attempt >= maxAttempts) {
          console.log(`  (transient-looking failure for "${def.name}", waiting 2s and retrying once: ${message.split('\n')[0]})`);
          await new Promise((resolve) => setTimeout(resolve, 2000));
          maxAttempts += 1;
          continue;
        }
      }
      if (attempt < maxAttempts) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    const { t, error } = outcome;
    const durationMs = Date.now() - started;
    totalChecks += t.checks;
    const record = {
      name: def.name,
      status: error ? 'failed' : 'passed',
      attempts: attempt,
      checks: t.checks,
      durationMs,
      error: error ? String(error.message || error) : null,
      details: t.details
    };
    results.push(record);
    const tag = `[${String(index + 1).padStart(2, '0')}/${selected.length}]`;
    if (error) {
      console.log(`${tag} FAIL  ${def.name}  (${(durationMs / 1000).toFixed(2)}s, ${t.checks} checks)`);
      console.log(`         -> ${String(error.message || error).split('\n').join('\n            ')}`);
      console.log(`         screenshot: tests/qa-artifacts/${slugify(def.name)}.png`);
    } else {
      console.log(`${tag} PASS  ${def.name}  (${(durationMs / 1000).toFixed(2)}s, ${t.checks} checks)`);
    }
  }
  await closeBrowser();

  const finishedAt = new Date();
  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.length - passed;
  const summary = {
    suite: 'gear-drop-smoke',
    task: 'task-1',
    tree: 'tree-3ac03f04241af8d4',
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    baseUrl: BASE_URL,
    browser: { executable: CHROME_PATH, engine: 'chromium (playwright-core)', playwright: require('playwright-core/package.json').version, headless: !process.env.QA_HEADFUL },
    fakeClock: true,
    totals: { tests: results.length, passed, failed, checks: totalChecks },
    tests: results
  };
  fs.writeFileSync(LAST_RUN_PATH, JSON.stringify(summary, null, 2) + '\n', 'utf8');

  console.log('\n============================ SUMMARY ============================');
  for (const r of results) console.log(`${r.status === 'passed' ? 'PASS' : 'FAIL'}  ${r.name}${r.status === 'failed' ? `\n      ${r.error.split('\n')[0]}` : ''}`);
  console.log('-----------------------------------------------------------------');
  console.log(`Tests: ${results.length}  Passed: ${passed}  Failed: ${failed}  Checks: ${totalChecks}  Duration: ${(summary.durationMs / 1000).toFixed(1)}s`);
  console.log(`Report: ${LAST_RUN_PATH}`);
  if (failed > 0) {
    console.log('Failed tests:');
    for (const r of results.filter((x) => x.status === 'failed')) console.log(` - ${r.name}\n   ${r.error.split('\n')[0]}`);
  }
  console.log(`RESULT: ${failed === 0 ? 'PASS' : 'FAIL'}`);
  console.log('=================================================================\n');
  process.exit(failed === 0 ? 0 : 1);
}

async function closeBrowser() {
  const b = browser;
  browser = null;
  if (!b) return;
  let proc = null;
  try { proc = b.process(); } catch (_) { /* ignore */ }
  let timer = null;
  try {
    await Promise.race([
      b.close().catch(() => {}),
      new Promise((resolve) => { timer = setTimeout(resolve, 2500); })
    ]);
  } catch (_) { /* ignore */ }
  if (timer) clearTimeout(timer);
  try { if (proc && proc.exitCode === null) proc.kill(); } catch (_) { /* ignore */ }
  await new Promise((resolve) => setTimeout(resolve, 100));
}

main().catch(async (err) => {
  console.error('\nFatal smoke-suite error:', err && err.stack ? err.stack : err);
  if (browser) { try { await closeBrowser(); } catch (_) { /* ignore */ } }
  try {
    fs.writeFileSync(LAST_RUN_PATH, JSON.stringify({
      suite: 'gear-drop-smoke', task: 'task-1', fatalError: String(err && err.stack ? err.stack : err),
      totals: { tests: results.length, passed: results.filter((r) => r.status === 'passed').length, failed: results.filter((r) => r.status === 'failed').length + 1, checks: 0 },
      tests: results
    }, null, 2) + '\n', 'utf8');
  } catch (_) { /* ignore */ }
  process.exit(1);
});
