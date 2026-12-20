/* Browser integration: real DOM/video, synthetic camera/poses and a stub of the MediaPipe model.
   NODE_PATH=/path/to/node_modules node tests/workout.browser.cjs
   Optional: MOTION_CHROMIUM_PATH=/path/to/chromium or MOTION_SPARTICUZ=1. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const fixture = path.join(root, 'tests/fixtures/short.webm');
const modelUrl = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.0/vision_bundle.mjs';
const stub = `
export class FilesetResolver { static async forVisionTasks() { return {}; } }
export class PoseLandmarker {
  static POSE_CONNECTIONS = [];
  static async createFromOptions() { return new PoseLandmarker(); }
  detectForVideo(video, timestamp, callback) {
    window.__detections += 1;
    callback({ landmarks: window.__pose ? [window.__pose] : [] });
  }
  close() {}
}`;
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.webm': 'video/webm' };
const server = http.createServer((req, res) => {
  const name = path.normalize(decodeURIComponent(new URL(req.url, 'http://localhost').pathname)).replace(/^\/+/, '');
  const file = path.resolve(root, name || 'index.html');
  if (!file.startsWith(`${root}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    const options = { headless: true, args: ['--mute-audio'] };
    if (process.env.MOTION_CHROMIUM_PATH) options.executablePath = process.env.MOTION_CHROMIUM_PATH;
    if (process.env.MOTION_SPARTICUZ === '1') {
      const module = require('@sparticuz/chromium');
      const sparticuz = module.default ?? module;
      options.executablePath = await sparticuz.executablePath();
      options.args.push(...sparticuz.args);
    }
    browser = await chromium.launch(options);
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route(modelUrl, (route) => route.fulfill({
      status: 200, contentType: 'text/javascript', body: stub, headers: { 'access-control-allow-origin': '*' }
    }));
    await page.addInitScript(() => {
      window.__detections = 0;
      window.__cameraRequests = 0;
      window.__streams = [];
      window.__audioStarts = 0;
      window.__pose = null;
      window.AudioContext = class {
        constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
        resume() { this.state = 'running'; return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
        createOscillator() {
          return {
            frequency: { setValueAtTime() {} }, connect() {}, disconnect() {},
            start() { window.__audioStarts += 1; }, stop() {}
          };
        }
        createGain() {
          return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, disconnect() {} };
        }
      };
      navigator.mediaDevices.getUserMedia = async () => {
        window.__cameraRequests += 1;
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 240;
        const ctx = canvas.getContext('2d');
        let index = 0;
        const paint = () => {
          ctx.fillStyle = index++ % 2 ? '#334638' : '#4a6350';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        };
        paint();
        const stream = canvas.captureStream(10);
        const track = stream.getVideoTracks()[0];
        const timer = setInterval(paint, 100);
        const stop = track.stop.bind(track);
        track.stop = () => { clearInterval(timer); stop(); };
        track.getSettings = () => ({ facingMode: 'user' });
        window.__streams.push(stream);
        return stream;
      };
      window.__setAngle = (angle, lean = 0) => {
        const points = Array.from({ length: 33 }, () => ({ x: NaN, y: NaN, visibility: 0 }));
        const sides = [{ shoulder: 11, hip: 23, knee: 25, ankle: 27 }, { shoulder: 12, hip: 24, knee: 26, ankle: 28 }];
        const set = (i, x, y) => { points[i] = { x: x / 320, y: y / 240, visibility: 1 }; };
        sides.forEach((side, i) => {
          const x = i ? 205 : 115;
          const direction = Math.PI / 2 + angle * Math.PI / 180;
          const hipX = x + 55 * Math.cos(direction), hipY = 125 + 55 * Math.sin(direction);
          set(side.knee, x, 125); set(side.ankle, x, 180);
          const radians = lean * Math.PI / 180;
          set(side.hip, hipX, hipY); set(side.shoulder, hipX + 50 * Math.sin(radians), hipY - 50 * Math.cos(radians));
        });
        window.__pose = points;
        return window.__detections;
      };
    });
    await page.goto(address);
    const open = (selector) => page.waitForSelector(`${selector}[open]`);
    const tracking = () => page.waitForFunction(() => document.querySelector('#tracking-status').textContent === 'АНАЛИЗ АКТИВЕН');
    async function feedExercise(angles = [146, 134, 95, 110, 146]) {
      for (const angle of angles) {
        const oldCount = await page.evaluate((value) => typeof value === 'number'
          ? window.__setAngle(value) : window.__setAngle(value.angle, value.lean), angle);
        await page.waitForFunction((previous) => window.__detections > previous, oldCount, { timeout: 5000 });
      }
    }
    const screens = [
      { width: 390, height: 844 }, { width: 280, height: 568 }, { width: 320, height: 480 },
      { width: 480, height: 320 }, { width: 568, height: 320 }, { width: 844, height: 390 }
    ];
    async function visible(selector, bounds) {
      const data = await page.locator(selector).evaluate((node) => {
        const rect = node.getBoundingClientRect();
        const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height,
          hit: node === target || node.contains(target), hidden: node.hidden };
      });
      assert.ok(!data.hidden && data.width > 0 && data.height > 0, `${selector} not visible: ${JSON.stringify(data)}`);
      assert.ok(data.x >= 0 && data.y >= 0 && data.right <= bounds.width && data.bottom <= bounds.height,
        `${selector} outside ${bounds.width}x${bounds.height}: ${JSON.stringify(data)}`);
      assert.ok(data.hit, `${selector} is covered: ${JSON.stringify(data)}`);
    }
    async function backToSetup() {
      const requests = await page.evaluate(() => window.__cameraRequests);
      await page.click('#new-workout');
      await open('#workout-setup');
      await open('#exercise-sheet');
      assert.equal(await page.evaluate(() => window.__cameraRequests), requests, 'переход к выбору не запускает камеру');
      await page.click('#exercise-sheet-done');
    }
    const noOverlap = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
    async function activeLayout(bounds) {
      await visible('#finish-workout', bounds);
      const layout = await page.evaluate(() => {
        const rect = (selector) => {
          const r = document.querySelector(selector).getBoundingClientRect();
          return { top: r.top, left: r.left, right: r.right, bottom: r.bottom };
        };
        return { score: rect('.hud-scoreboard'), banner: rect('.advice-banner'), view: rect('.squat-view'), footer: rect('.controls'),
          overflow: document.documentElement.scrollWidth > innerWidth };
      });
      assert.ok(!layout.overflow, `horizontal overflow: ${JSON.stringify(bounds)}`);
      for (const [a, b] of [['score', 'banner'], ['score', 'view'], ['banner', 'view'], ['banner', 'footer']]) {
        assert.ok(noOverlap(layout[a], layout[b]), `${a}/${b} overlap at ${JSON.stringify(bounds)}: ${JSON.stringify(layout)}`);
      }
    }

    // Local video: merely choosing a file must not start decoding or request a camera.
    await page.locator('#videoFileInput').setInputFiles(fixture);
    await open('#workout-setup');
    assert.match(await page.locator('#setup-source').textContent(), /short\.webm/);
    assert.equal(await page.evaluate(() => window.__cameraRequests), 0);
    assert.equal(await page.locator('#camera').getAttribute('src'), null);
    assert.equal(await page.locator('[data-goal="10"]').getAttribute('aria-pressed'), 'true');
    for (const screen of screens) {
      await page.setViewportSize(screen);
      await visible('#start-workout', screen);
      await visible('#free-goal', screen);
      await visible('[data-goal="5"]', screen);
      await visible('[data-goal="20"]', screen);
    }
    await page.setViewportSize(screens[0]);
    await page.locator('#custom-goal').focus();
    await page.click('#start-workout');
    assert.equal(await page.locator('#goal-error').isVisible(), true);
    assert.equal(await page.evaluate(() => window.__cameraRequests), 0);
    await page.locator('#custom-goal').fill('7');
    await page.click('[data-goal="15"]');
    assert.equal(await page.locator('#custom-goal').inputValue(), '');
    assert.equal(await page.locator('[data-goal="15"]').getAttribute('aria-pressed'), 'true');
    await page.click('#start-workout');
    await tracking();
    // Debug Overlay работает в реальном DOM поверх canvas, но не зеркалируется.
    await page.waitForFunction(() => document.querySelector('#debug-data').textContent.includes('Frame: поза отсутствует'));
    const debugStyle = await page.locator('#debug-overlay').evaluate((node) => {
      const css = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      const header = document.querySelector('.topbar').getBoundingClientRect();
      return { open: node.dataset.expanded === 'true', color: css.color, background: css.backgroundColor, font: css.fontFamily,
        size: css.fontSize, transform: css.transform, bottom: rect.bottom, headerTop: header.top,
        ariaHidden: Boolean(node.closest('[aria-hidden="true"]')) };
    });
    assert.equal(debugStyle.open, true);
    assert.equal(debugStyle.color, 'rgb(0, 255, 102)');
    assert.match(debugStyle.background, /^rgba\(0, 0, 0, 0\./);
    assert.match(debugStyle.font, /monospace/i);
    assert.equal(debugStyle.size, '12px');
    assert.equal(debugStyle.transform, 'none');
    assert.ok(debugStyle.bottom <= debugStyle.headerTop && !debugStyle.ariaHidden);
    const oldDetections = await page.evaluate(() => window.__setAngle(175));
    await page.waitForFunction((previous) => window.__detections > previous &&
      document.querySelector('#debug-data').textContent.includes('Knee FSM avg: 175.0°'), oldDetections);
    const debugText = await page.locator('#debug-data').textContent();
    assert.match(debugText, /State \/ Phase: STANDING/);
    assert.match(debugText, /Raw Reps: 0/);
    assert.match(debugText, /Visibility \/ Presence/);
    assert.match(debugText, /Hip L\/R/);
    await page.click('#debug-toggle');
    assert.equal(await page.locator('#debug-toggle').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#debug-data').isVisible(), false);
    const previous = await page.evaluate(() => window.__setAngle(130));
    await page.waitForFunction((value) => window.__detections > value &&
      document.querySelector('#debug-data').textContent.includes('Knee FSM avg: 130.0°'), previous);
    await page.click('#debug-toggle');
    assert.equal(await page.locator('#debug-toggle').getAttribute('aria-expanded'), 'true');
    for (const screen of screens) { await page.setViewportSize(screen); await activeLayout(screen); }
    await page.setViewportSize({ width: 280, height: 568 });
    const compactDebug = await page.locator('#debug-overlay').evaluate((node) => {
      node.scrollLeft = 0;
      const panel = node.getBoundingClientRect();
      const pre = node.querySelector('pre').getBoundingClientRect();
      node.scrollLeft = node.scrollWidth;
      return { height: panel.height, client: node.clientWidth, width: node.scrollWidth, left: node.scrollLeft,
        preTop: pre.top, preBottom: pre.bottom, preLeft: pre.left, panelTop: panel.top, panelBottom: panel.bottom,
        panelRight: panel.right, whiteSpace: getComputedStyle(node.querySelector('pre')).whiteSpace };
    });
    assert.ok(compactDebug.height <= 18 && compactDebug.width > compactDebug.client && compactDebug.left > 0,
      `компактная телеметрия не прокручивается: ${JSON.stringify(compactDebug)}`);
    assert.ok(compactDebug.preTop >= compactDebug.panelTop && compactDebug.preBottom <= compactDebug.panelBottom &&
      compactDebug.preLeft < compactDebug.panelRight, `данные не видны в компактной панели: ${JSON.stringify(compactDebug)}`);
    assert.equal(compactDebug.whiteSpace, 'nowrap');
    await page.locator('#debug-overlay').evaluate((node) => { node.scrollLeft = 0; node.focus(); });
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.querySelector('#debug-overlay').scrollLeft > 0);
    await page.locator('#debug-overlay').evaluate((node) => { node.scrollLeft = 0; });
    await page.click('#debug-toggle');
    assert.equal(await page.locator('#debug-toggle').getAttribute('aria-expanded'), 'false');
    await page.click('#debug-toggle');
    assert.equal(await page.locator('#debug-toggle').getAttribute('aria-expanded'), 'true');
    await page.setViewportSize(screens[0]);
    assert.equal(await page.locator('#rep-target').textContent(), '/ 15');
    assert.equal(await page.locator('#rep-progress').getAttribute('aria-valuemax'), '15');
    assert.equal(await page.evaluate(() => window.__cameraRequests), 0);
    await page.click('#finish-workout');
    await open('#workout-results');
    assert.equal(await page.locator('#results-reps').textContent(), '0');
    assert.equal(await page.locator('#results-goal').textContent(), 'из 15');
    assert.equal(await page.locator('#results-score-value').textContent(), '—');
    assert.equal(await page.locator('#results-grade').textContent(), 'Недостаточно данных');
    assert.match(await page.locator('#results-error-state').textContent(), /Завершённых повторов пока нет/);
    assert.notEqual(await page.locator('#results-coach').textContent(), '');
    assert.equal(await page.locator('#camera').getAttribute('src'), null);
    await backToSetup();
    assert.match(await page.locator('#setup-source').textContent(), /short\.webm/);
    await page.click('#cancel-setup');

    // Real analyzer, controlled input poses and a one-repetition custom goal.
    await page.click('#toggle-camera');
    await open('#workout-setup');
    assert.equal(await page.evaluate(() => window.__cameraRequests), 0);
    await page.locator('#custom-goal').fill('1');
    await page.click('#start-workout');
    await tracking();
    assert.equal(await page.evaluate(() => window.__cameraRequests), 1);
    for (const screen of screens) { await page.setViewportSize(screen); await activeLayout(screen); }
    await page.setViewportSize(screens[0]);
    await feedExercise();
    await open('#workout-results');
    assert.equal(await page.locator('#results-status').textContent(), 'ЦЕЛЬ ДОСТИГНУТА');
    assert.equal(await page.locator('#results-reps').textContent(), '1');
    assert.equal(await page.locator('#results-goal').textContent(), 'из 1');
    assert.equal(await page.evaluate(() => window.__audioStarts), 1);
    assert.equal(await page.evaluate(() => window.__streams[0].getVideoTracks()[0].readyState), 'ended');
    const lastFrame = await page.evaluate(() => window.__detections);
    await page.waitForTimeout(350);
    assert.equal(await page.evaluate(() => window.__detections), lastFrame);
    assert.equal(await page.locator('#results-score-value').textContent(), '100');
    assert.equal(await page.locator('#results-grade').textContent(), 'Отличная форма');
    assert.equal(await page.locator('#results-clean').textContent(), '1 / 1');
    assert.match(await page.locator('#results-score-ring').getAttribute('aria-label'), /100.*1 из 1/);
    for (const screen of screens) {
      await page.setViewportSize(screen);
      await visible('#close-results', screen);
      await visible('#new-workout', screen);
      await visible('#repeat-workout', screen);
      const layout = await page.evaluate(() => {
        const dialog = document.querySelector('#workout-results');
        const content = document.querySelector('#summary-scroll');
        const footer = document.querySelector('.summary-actions').getBoundingClientRect();
        const buttons = Array.from(document.querySelectorAll('.summary-actions button'), (b) => b.getBoundingClientRect());
        return { width: content.clientWidth, scrollWidth: content.scrollWidth, height: content.clientHeight,
          scrollHeight: content.scrollHeight, footerTop: footer.top, buttons: buttons.map(({top,bottom,left,right}) => ({top,bottom,left,right})),
          backdropOpen: dialog.open };
      });
      assert.ok(layout.backdropOpen && layout.width >= layout.scrollWidth && layout.height > 50 && layout.scrollHeight > layout.height,
        `Итоги не прокручиваются или выходят за экран ${JSON.stringify(screen)}: ${JSON.stringify(layout)}`);
      assert.ok(noOverlap(layout.buttons[0], layout.buttons[1]), 'кнопки итогов не должны перекрываться');
      await page.locator('#summary-scroll').evaluate((node) => { node.scrollTop = node.scrollHeight; });
      assert.ok(await page.locator('#summary-scroll').evaluate((node) => node.scrollTop > 0));
      const limits = await page.locator('.summary-disclaimer').boundingBox();
      assert.ok(limits.y + limits.height <= layout.footerTop + 1, 'ограничения видны над закреплёнными действиями');
    }
    await page.setViewportSize(screens[0]);

    // Повтор сразу возвращает камеру, оставляя упражнение и цель, но не статистику.
    await page.click('#repeat-workout');
    await tracking();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'finish-workout');
    assert.equal(await page.evaluate(() => window.__cameraRequests), 2);
    assert.equal(await page.locator('#rep-count').textContent(), '0');
    assert.equal(await page.locator('#rep-target').textContent(), '/ 1');
    assert.equal(await page.locator('#active-exercise').textContent(), 'ПРИСЕДАНИЯ');
    await feedExercise();
    await open('#workout-results');
    assert.equal(await page.locator('#results-reps').textContent(), '1');
    assert.equal(await page.evaluate(() => window.__audioStarts), 2);

    // Start afresh in free mode; switching sources preserves completed reps.
    await backToSetup();
    await page.click('#free-goal');
    await page.click('#start-workout');
    await tracking();
    assert.equal(await page.locator('#rep-count').textContent(), '0');
    assert.equal(await page.locator('#rep-target').textContent(), '∞');
    assert.equal(await page.locator('#rep-progress').isHidden(), true);
    await feedExercise([175, 130, 110, 114, 140, 175]);
    assert.equal(await page.locator('#rep-count').textContent(), '1', 'недосед засчитывается');
    await page.waitForFunction(() => document.querySelector('#squat-feedback').textContent.includes('Недосед'));
    assert.equal(await page.locator('#advice-banner').getAttribute('data-level'), 'warning');
    // Реальная длинная подсказка не должна перекрывать HUD даже на маленьких экранах.
    assert.equal(await page.locator('#advice-banner').getAttribute('tabindex'), '0');
    for (const screen of screens) { await page.setViewportSize(screen); await activeLayout(screen); }
    await page.setViewportSize(screens[0]);
    // Небольшой наклон показывает жёлтую подсказку, но не снижает чистоту.
    await feedExercise([175, { angle: 130, lean: 51 }]);
    await page.waitForFunction(() => document.querySelector('#advice-banner').dataset.level === 'warning'
      && document.querySelector('#squat-feedback').textContent.includes('Наклон корпуса близок'));
    await feedExercise([{ angle: 92, lean: 51 }, { angle: 110, lean: 51 }, { angle: 175, lean: 51 }]);
    await feedExercise();
    await page.waitForFunction(() => document.querySelector('#rep-count').textContent === '3');
    await page.locator('#videoFileInput').setInputFiles(fixture);
    await tracking();
    assert.equal(await page.locator('#rep-count').textContent(), '3');
    assert.equal(await page.locator('#rep-target').textContent(), '∞');
    await page.click('#toggle-camera');
    await tracking();
    assert.equal(await page.locator('#rep-count').textContent(), '3');
    await page.click('#finish-workout');
    await open('#workout-results');
    assert.equal(await page.locator('#results-status').textContent(), 'ПОДХОД ЗАВЕРШЁН');
    assert.equal(await page.locator('#results-reps').textContent(), '3');
    assert.equal(await page.locator('#results-goal').textContent(), 'без цели');
    assert.equal(await page.evaluate(() => window.__audioStarts), 2, 'ручное завершение не добавляет сигнал');
    assert.equal(await page.locator('#results-score-value').textContent(), '66,6');
    assert.equal(await page.locator('#results-grade').textContent(), 'Требует внимания');
    assert.equal(await page.locator('#results-clean').textContent(), '2 / 3');
    assert.match(await page.locator('#results-error-list').textContent(), /Недостаточная глубина приседания.*1 попытка/);
    assert.match(await page.locator('#results-coach').textContent(), /комфортной амплитуде/);

    await backToSetup();
    await page.click('#start-workout');
    await tracking();
    assert.equal(await page.locator('#rep-count').textContent(), '0');
    assert.equal(await page.locator('#rep-target').textContent(), '/ 10');
    assert.equal(await page.locator('#rep-progress').getAttribute('aria-valuenow'), '0');
    await page.click('#finish-workout');
    await open('#workout-results');

    // A large, valid custom number must remain complete and not collide with the HUD.
    await backToSetup();
    await page.locator('#custom-goal').fill('9007199254740991');
    await page.click('#start-workout');
    await tracking();
    assert.equal(await page.locator('#rep-target').textContent(), '/ 9007199254740991');
    for (const screen of screens) {
      await page.setViewportSize(screen);
      await activeLayout(screen);
      const hud = await page.evaluate(() => {
        const rect = (selector) => {
          const r = document.querySelector(selector).getBoundingClientRect();
          return { top: r.top, left: r.left, right: r.right, bottom: r.bottom };
        };
        return { target: rect('#rep-target'), phase: rect('.hud-phase-group'), score: rect('.hud-scoreboard') };
      });
      assert.ok(hud.target.left >= hud.score.left && hud.target.right <= hud.score.right,
        `large target outside scoreboard at ${JSON.stringify(screen)}: ${JSON.stringify(hud)}`);
      assert.ok(noOverlap(hud.target, hud.phase), `large target overlaps phase: ${JSON.stringify(hud)}`);
    }
    await page.setViewportSize(screens[0]);
    await page.locator('#videoFileInput').setInputFiles(fixture);
    await tracking();
    for (const screen of screens) { await page.setViewportSize(screen); await activeLayout(screen); }
    await page.setViewportSize(screens[0]);
    await page.click('#finish-workout');
    await open('#workout-results');
    assert.equal(await page.locator('#results-goal').textContent(), 'из 9007199254740991');
    await page.setViewportSize({ width: 280, height: 568 });
    await page.locator('#results-goal').scrollIntoViewIfNeeded();
    const longGoal = await page.evaluate(() => {
      const goal = document.querySelector('#results-goal').getBoundingClientRect();
      const card = document.querySelector('#results-goal').closest('.summary-metric').getBoundingClientRect();
      const scroll = document.querySelector('#summary-scroll');
      return { goalLeft: goal.left, goalRight: goal.right, cardLeft: card.left, cardRight: card.right,
        width: scroll.clientWidth, scrollWidth: scroll.scrollWidth };
    });
    assert.ok(longGoal.goalLeft >= longGoal.cardLeft && longGoal.goalRight <= longGoal.cardRight
      && longGoal.scrollWidth <= longGoal.width, `длинная цель не помещается: ${JSON.stringify(longGoal)}`);
    await page.setViewportSize(screens[0]);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'close-results');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'summary-scroll');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'repeat-workout');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'new-workout');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#workout-results').isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'toggle-camera');
    assert.deepEqual(errors, []);
    console.log('PASS подходы: настройка до источника, цель и Web Audio, свободный режим, итоги, смена источников и мобильная адаптация');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
