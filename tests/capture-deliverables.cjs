/* Capture curated README screenshots from the current build. */
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const URL = process.env.GEAR_DROP_URL || 'http://127.0.0.1:4183/';
const OUT = path.join(__dirname, '..', 'screenshots');
const MAP = { deagle: 'niko', smoke: 'karrigan', ak: 'im', scout: 'danking' };

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--force-color-profile=srgb'] });

  // --- Desktop: brief, gameplay, drag feedback, results -------------------
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'no-preference' });
  const page = await desktop.newPage();
  await page.addInitScript(() => { try { localStorage.clear(); localStorage.setItem('geardrop.muted.v1', '1'); } catch (_) {} });
  await page.goto(URL, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(650);
  await page.screenshot({ path: path.join(OUT, 'brief-desktop.png') });

  await page.locator('[data-action="start"]').click();
  await page.waitForTimeout(550);
  await page.screenshot({ path: path.join(OUT, 'gameplay-desktop.png') });

  // Drag the Smoke Bomb over karrigan and hold the preview for the capture.
  const src = page.locator('.gear-card[data-gear="smoke"]');
  const dst = page.locator('.owner-card[data-owner="karrigan"]');
  const sb = await src.boundingBox();
  const db = await dst.boundingBox();
  await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
  await page.mouse.down();
  await page.mouse.move(sb.x + sb.width / 2 + 14, sb.y + sb.height / 2 - 12, { steps: 3 });
  await page.mouse.move(db.x + db.width / 2, db.y + db.height / 2, { steps: 14 });
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(OUT, 'drag-feedback.png') });
  await page.mouse.up();
  await page.waitForTimeout(250);
  await desktop.close();

  // Results: deterministic paused clock with reduced-motion so the settled
  // modal is on screen immediately after the final whistle.
  const resultCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const rp = await resultCtx.newPage();
  await rp.addInitScript(() => { try { localStorage.clear(); localStorage.setItem('geardrop.muted.v1', '1'); } catch (_) {} });
  await rp.clock.install({ time: new Date('2026-01-01T12:00:00') });
  await rp.goto(URL, { waitUntil: 'load' });
  await rp.clock.runFor(500);
  await rp.evaluate(() => document.querySelector('[data-action="start"]').click());
  await rp.clock.runFor(300);
  for (let wave = 0; wave < 4; wave += 1) {
    for (const [gear, owner] of Object.entries(MAP)) {
      await rp.evaluate(([g, o]) => {
        document.querySelector(`.gear-card[data-gear="${g}"]`).click();
        document.querySelector(`.owner-card[data-owner="${o}"]`).click();
      }, [gear, owner]);
      await rp.clock.runFor(70);
    }
    await rp.clock.runFor(760);
  }
  const beforeEnd = await rp.evaluate(() => window.__GEAR_DROP__.getState());
  await rp.clock.runFor(60000);
  await rp.clock.runFor(120);
  const afterEnd = await rp.evaluate(() => ({ s: window.__GEAR_DROP__.getState(), opacity: getComputedStyle(document.querySelector('#modal')).opacity, title: document.querySelector('.result-heading') && document.querySelector('.result-heading').innerText }));
  console.log('results state', JSON.stringify({ beforeEnd: { score: beforeEnd.score, wave: beforeEnd.wave, deliveries: beforeEnd.deliveries }, afterEnd }));
  await rp.screenshot({ path: path.join(OUT, 'results-desktop.png') });
  await resultCtx.close();

  // --- Mobile: brief and gameplay -----------------------------------------
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, reducedMotion: 'no-preference' });
  const mp = await mobile.newPage();
  await mp.addInitScript(() => { try { localStorage.clear(); localStorage.setItem('geardrop.muted.v1', '1'); } catch (_) {} });
  await mp.goto(URL, { waitUntil: 'networkidle' });
  await mp.evaluate(() => document.fonts.ready);
  await mp.waitForTimeout(650);
  await mp.screenshot({ path: path.join(OUT, 'brief-mobile.png') });
  const startBox = await mp.locator('[data-action="start"]').boundingBox();
  await mp.touchscreen.tap(startBox.x + startBox.width / 2, startBox.y + startBox.height / 2);
  await mp.waitForTimeout(550);
  await mp.screenshot({ path: path.join(OUT, 'gameplay-mobile.png') });
  await mobile.close();

  await browser.close();
  console.log('Captured:', fs.readdirSync(OUT).filter(f => f.endsWith('.png')).join(', '));
})().catch(err => { console.error(err); process.exit(1); });
