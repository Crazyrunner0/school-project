import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { trackWorkout, assertAllRecommendations } from './helpers/workoutAnalytics.mjs';

// Загружаем настоящий браузерный ES-модуль без сборки. Геометрия синтетическая:
// эти тесты проверяют логику, но не точность MediaPipe на реальном видео.
const geometry = await readFile(new URL('../geometry.js', import.meta.url));
const geometryUrl = `data:text/javascript;base64,${geometry.toString('base64')}`;
const source = (await readFile(new URL('../pushUpAnalyzer.js', import.meta.url), 'utf8'))
  .replace("'./geometry.js'", `'${geometryUrl}'`);
const { PushUpAnalyzer, PUSHUP_PHASE: PHASE, PUSHUP_ERROR: ERROR } =
  await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

// Сначала строим углы в пикселях, а затем нормируем отдельно по ширине и высоте.
function makePose({ angle = 170, body = 180, side = 'left', mirrored = false,
  width = 1000, height = 600, visibility = 1, shiftX = 0, shiftY = 0 } = {}) {
  const points = Array.from({ length: 33 }, () => ({ x: NaN, y: NaN, visibility: 0 }));
  const ids = side === 'left' ? [11, 13, 15, 23, 27] : [12, 14, 16, 24, 28];
  const shoulder = { x: 200, y: 240 };
  const ankle = { x: 800, y: 300 };
  const wrist = { x: 220, y: 420 };
  const midpointWithAngle = (a, b, degrees, sign) => {
    const dx = b.x - a.x, dy = b.y - a.y, span = Math.hypot(dx, dy);
    const offset = span / 2 * Math.tan((180 - degrees) * Math.PI / 360);
    return { x: (a.x + b.x) / 2 + sign * (-dy / span) * offset,
      y: (a.y + b.y) / 2 + sign * (dx / span) * offset };
  };
  const elbow = midpointWithAngle(shoulder, wrist, angle, -1);
  const hip = midpointWithAngle(shoulder, ankle, body, 1);
  for (const [index, point] of ids.map((id, i) => [id, [shoulder, elbow, wrist, hip, ankle][i]])) {
    const x = point.x + shiftX;
    points[index] = { x: (mirrored ? width - x : x) / width, y: (point.y + shiftY) / height,
      visibility, presence: visibility };
  }
  return points;
}

function both(left = {}, right = {}) {
  const a = makePose({ side: 'left', ...left });
  const b = makePose({ side: 'right', shiftX: 8, ...right });
  for (const index of [12, 14, 16, 24, 28]) a[index] = b[index];
  return a;
}
const analyzer = (options = {}) => new PushUpAnalyzer({ videoWidth: 1000, videoHeight: 600, ...options });
const feed = (instance, options, time) => instance.update(makePose(options), time);
function fullRep(instance, start = 0, options = {}) {
  feed(instance, { ...options, angle: 170 }, start);
  feed(instance, { ...options, angle: 130 }, start + 100);
  feed(instance, { ...options, angle: 90 }, start + 200);
  feed(instance, { ...options, angle: 125 }, start + 300);
  return feed(instance, { ...options, angle: 170 }, start + 400);
}

test('контракт результата и полный автомат TOP → DESCENDING → BOTTOM → ASCENDING → TOP', () => {
  const pushup = analyzer();
  let result = feed(pushup, {}, 0);
  assert.deepEqual(Object.keys(result), ['repCount', 'currentPhase', 'currentErrors', 'feedbackMessage',
    'statusColor', 'highlightedPoints']);
  assert.equal(result.currentPhase, PHASE.TOP);
  assert.equal(result.statusColor, 'green');
  assert.match(result.feedbackMessage, /изгиб позвоночника и контакт с полом не определяются/i);
  assert.equal(feed(pushup, { angle: 130 }, 100).currentPhase, PHASE.DESCENDING);
  assert.equal(feed(pushup, { angle: 90 }, 200).currentPhase, PHASE.BOTTOM);
  assert.equal(feed(pushup, { angle: 125 }, 300).currentPhase, PHASE.ASCENDING);
  result = feed(pushup, {}, 400);
  assert.equal(result.currentPhase, PHASE.TOP);
  assert.equal(result.repCount, 1);
  assert.deepEqual(result.currentErrors, []);
  assert.match(result.feedbackMessage, /Повтор засчитан/);
  for (const time of [500, 600, 700]) assert.equal(feed(pushup, {}, time).repCount, 1);
});

test('базовый интерфейс update(landmarks) использует performance.now()', () => {
  const pushup = analyzer();
  let result;
  for (const angle of [170, 130, 90, 120, 170]) result = pushup.update(makePose({ angle }));
  assert.equal(result.repCount, 1);
});

test('верх строго больше 145°, начало спуска строго меньше 135°', () => {
  const pushup = analyzer();
  assert.equal(feed(pushup, { angle: 90 }, 0).currentPhase, PHASE.WAITING);
  assert.equal(feed(pushup, { angle: 145 }, 100).currentPhase, PHASE.WAITING);
  assert.equal(feed(pushup, { angle: 145.01 }, 200).currentPhase, PHASE.TOP);
  assert.equal(feed(pushup, { angle: 135 }, 300).currentPhase, PHASE.TOP);
  assert.equal(feed(pushup, { angle: 134.99 }, 400).currentPhase, PHASE.DESCENDING);
});

for (const bottom of [99.99, 100, 100.01, 110]) {
  test(`нижняя точка строго меньше 100°: ${bottom}°`, () => {
    const pushup = analyzer();
    feed(pushup, {}, 0);
    const low = feed(pushup, { angle: bottom }, 100);
    assert.equal(low.currentPhase, bottom < 100 ? PHASE.BOTTOM : PHASE.DESCENDING);
    const up = feed(pushup, { angle: 130 }, 200);
    assert.equal(up.currentErrors.includes(ERROR.SHALLOW), bottom >= 100);
    const result = feed(pushup, {}, 300);
    assert.equal(result.repCount, bottom < 100 ? 1 : 0);
    assert.equal(result.currentErrors.includes(ERROR.SHALLOW), bottom >= 100);
    if (bottom >= 100) assert.match(result.feedbackMessage, /Отжимайтесь глубже.*не засчитан/i);
  });
}

test('после наблюдавшегося низа 145° не завершает повтор, а 145.01° завершает', () => {
  const pushup = analyzer();
  feed(pushup, {}, 0);
  feed(pushup, { angle: 99 }, 100);
  const almost = feed(pushup, { angle: 145 }, 200);
  assert.equal(almost.currentPhase, PHASE.ASCENDING);
  assert.equal(almost.repCount, 0);
  assert.equal(feed(pushup, { angle: 145.01 }, 300).repCount, 1);
});

test('неизвестный низ не предполагается; наблюдаемый низ засчитывается и без промежуточного подъёма', () => {
  const pushup = analyzer();
  feed(pushup, { angle: 146 }, 0);
  feed(pushup, { angle: 130 }, 100);
  assert.equal(feed(pushup, { angle: 146 }, 200).repCount, 0);
  feed(pushup, { angle: 99 }, 300);
  assert.equal(feed(pushup, { angle: 146 }, 400).repCount, 1);
});

test('неглубокий разворот можно исправить до возврата наверх без переноса ошибки', () => {
  const pushup = analyzer();
  feed(pushup, {}, 0);
  feed(pushup, { angle: 110 }, 100);
  assert.ok(feed(pushup, { angle: 120 }, 200).currentErrors.includes(ERROR.SHALLOW));
  const low = feed(pushup, { angle: 99 }, 300);
  assert.equal(low.currentPhase, PHASE.BOTTOM);
  assert.ok(!low.currentErrors.includes(ERROR.SHALLOW));
  assert.equal(feed(pushup, {}, 400).repCount, 1);
  assert.deepEqual(pushup.summaryAttempt.errors, []);
});

test('недостаточная глубина выявляется только при начале подъёма, а не на пути вниз', () => {
  const pushup = analyzer();
  feed(pushup, {}, 0);
  const down = feed(pushup, { angle: 110 }, 100);
  assert.ok(!down.currentErrors.includes(ERROR.SHALLOW));
  const up = feed(pushup, { angle: 115 }, 200);
  assert.equal(up.currentPhase, PHASE.ASCENDING);
  assert.ok(up.currentErrors.includes(ERROR.SHALLOW));
  assert.match(up.feedbackMessage, /Отжимайтесь глубже/);
  assert.equal(feed(pushup, {}, 300).repCount, 0);
});

test('разворот на 145° или ниже без полного верха предупреждает и не засчитывается', () => {
  for (const peak of [140, 144.99, 145]) {
    const pushup = analyzer();
    feed(pushup, {}, 0);
    feed(pushup, { angle: 80 }, 100);
    assert.equal(feed(pushup, { angle: peak }, 200).repCount, 0);
    const reversal = feed(pushup, { angle: peak - 4 }, 300);
    assert.equal(reversal.repCount, 0);
    assert.equal(reversal.currentPhase, PHASE.WAITING);
    assert.ok(reversal.currentErrors.includes(ERROR.SHORT_TOP), String(peak));
    assert.match(reversal.feedbackMessage, /Выпрямляйте руки вверху/);
    assert.equal(feed(pushup, {}, 400).repCount, 0);
  }
});

test('плато 600 мс не выше 145° даёт временную подсказку; продолженный подъём может быть чистым', () => {
  const pushup = analyzer();
  const stats = trackWorkout(pushup, 'pushup');
  feed(pushup, {}, 0);
  feed(pushup, { angle: 80 }, 100);
  feed(pushup, { angle: 120 }, 200);
  assert.ok(!feed(pushup, { angle: 120 }, 799).currentErrors.includes(ERROR.SHORT_TOP));
  assert.ok(feed(pushup, { angle: 120 }, 800).currentErrors.includes(ERROR.SHORT_TOP));
  assert.ok(!feed(pushup, { angle: 130 }, 850).currentErrors.includes(ERROR.SHORT_TOP));
  assert.equal(feed(pushup, {}, 900).repCount, 1);
  assert.deepEqual(pushup.summaryAttempt.errors, []);
  assert.equal(stats.snapshot(1000, 1).cleanReps, 1);
});

for (const [body, expected] of [
  [140, ERROR.HIP_SAG], [149.99, ERROR.HIP_SAG], [150, ERROR.BODY_ALIGNMENT],
  [155, ERROR.BODY_ALIGNMENT], [159.99, ERROR.BODY_ALIGNMENT], [160, null],
  [170, null], [180, null], [195, null], [195.01, ERROR.HIP_HIGH], [210, ERROR.HIP_HIGH]
]) {
  test(`ориентированный угол таза ${body}°: ${expected ?? 'без замечания'}`, () => {
    for (const mirrored of [false, true]) {
      const pushup = analyzer();
      const result = feed(pushup, { body, mirrored }, 0);
      assert.deepEqual(result.currentErrors, expected ? [expected] : [], `${body}, mirrored=${mirrored}`);
      assert.equal(result.statusColor, expected === ERROR.HIP_SAG ? 'red' : expected ? 'yellow' : 'green');
      if (expected === ERROR.HIP_SAG) {
        assert.deepEqual(result.highlightedPoints, [11, 23]);
        assert.deepEqual(pushup.getHighlightedSegments(), [{ start: 11, end: 23, level: 'danger' }]);
      } else {
        assert.deepEqual(result.highlightedPoints, []);
        assert.deepEqual(pushup.getHighlightedSegments(), []);
      }
    }
  });
}

test('голова слева или справа, обе стороны и разные пропорции кадра дают один результат', () => {
  for (const side of ['left', 'right']) for (const mirrored of [false, true]) {
    for (const [width, height] of [[1000, 600], [1280, 720], [1920, 1080]]) {
      const pushup = analyzer({ videoWidth: width, videoHeight: height });
      const result = fullRep(pushup, 0, { side, mirrored, width, height });
      assert.equal(result.repCount, 1, `${side}, ${mirrored}, ${width}×${height}`);
      const sag = feed(pushup, { side, mirrored, width, height, body: 140 }, 500);
      assert.deepEqual(sag.highlightedPoints, side === 'left' ? [11, 23] : [12, 24]);
      assert.equal(sag.statusColor, 'red');
    }
  }
});

test('выбор по средней visibility всех пяти точек, а не по минимуму одной точки', () => {
  const pushup = analyzer();
  const pose = both({ visibility: 1 }, { visibility: 0.9 });
  pose[13].visibility = 0.6; // средняя слева 0.92, справа 0.90
  pushup.update(pose, 0);
  assert.equal(pushup.activeSide, 'left');
  const shifted = both({ visibility: 0.7 }, { visibility: 0.95 });
  pushup.update(shifted, 100);
  assert.equal(pushup.activeSide, 'left'); // выбранный TOP не скачет из-за visibility
  pushup.resetTracking();
  pushup.update(shifted, 200);
  assert.equal(pushup.activeSide, 'right');
});

test('выбранная сторона фиксируется на попытку, при её потере попытка отменяется', () => {
  const pushup = analyzer();
  pushup.update(both({ angle: 170, visibility: 0.95 }, { angle: 170, visibility: 0.8 }), 0);
  // Другая сторона стала виднее именно на первом кадре спуска.
  const down = pushup.update(both({ angle: 130, visibility: 0.6 }, { angle: 170, visibility: 1 }), 100);
  assert.equal(down.currentPhase, PHASE.DESCENDING);
  assert.equal(pushup.activeSide, 'left');
  pushup.update(both({ angle: 90, visibility: 0.6 }, { angle: 170, visibility: 1 }), 200);
  pushup.update(both({ angle: 125, visibility: 0.6 }, { angle: 170, visibility: 1 }), 300);
  assert.equal(pushup.update(both({ angle: 170, visibility: 0.6 }, { angle: 170, visibility: 1 }), 400).repCount, 1);

  pushup.update(both({ angle: 130, visibility: 0.95 }, { angle: 170, visibility: 0.8 }), 500);
  const lost = both({ angle: 90, visibility: 0 }, { angle: 90, visibility: 1 });
  const result = pushup.update(lost, 600);
  assert.equal(result.currentPhase, PHASE.WAITING);
  assert.equal(result.repCount, 1);
  assert.equal(pushup.activeSide, null);
  const otherTop = pushup.update(both({ visibility: 0 }, { angle: 170, visibility: 1 }), 700);
  assert.equal(otherTop.currentPhase, PHASE.TOP);
  assert.equal(otherTop.repCount, 1);
});

test('потеря, недостоверность или выход любой из пяти точек из кадра отменяют попытку', () => {
  for (const index of [11, 13, 15, 23, 27]) {
    for (const mutate of [
      (point) => { point.visibility = 0.49; },
      (point) => { point.visibility = undefined; },
      (point) => { point.visibility = 1.01; },
      (point) => { point.presence = 0.49; },
      (point) => { point.presence = NaN; },
      (point) => { point.x = NaN; },
      (point) => { point.y = 1.01; }
    ]) {
      const pushup = analyzer();
      feed(pushup, {}, 0);
      feed(pushup, { angle: 90 }, 100);
      const bad = makePose({ angle: 120 });
      mutate(bad[index]);
      const result = pushup.update(bad, 200);
      assert.equal(result.currentPhase, PHASE.WAITING, `point ${index}`);
      assert.equal(result.repCount, 0);
      assert.equal(result.statusColor, 'yellow');
      assert.deepEqual(result.highlightedPoints, []);
      assert.equal(feed(pushup, {}, 300).repCount, 0);
    }
  }
  const pushup = analyzer();
  assert.equal(pushup.update(null, 0).currentPhase, PHASE.WAITING);
  assert.equal(pushup.update([], 100).currentPhase, PHASE.WAITING);
});

test('граница надёжности 0.5 включительно допустима', () => {
  const pushup = analyzer();
  const result = feed(pushup, { visibility: 0.5 }, 0);
  assert.equal(result.currentPhase, PHASE.TOP);
  assert.equal(result.statusColor, 'green');
});

test('некорректное время отменяет незавершённую попытку, не позволяя завершить её после ошибки', () => {
  const pushup = analyzer();
  feed(pushup, {}, 0);
  feed(pushup, { angle: 90 }, 100);
  assert.throws(() => feed(pushup, { angle: 120 }, 100), RangeError);
  assert.equal(pushup.currentPhase, PHASE.WAITING);
  assert.equal(feed(pushup, {}, 101).repCount, 0);
  assert.throws(() => feed(pushup, {}, Number.NaN), RangeError);
});

test('явно неподходящая геометрия и фронтальная проекция не создают повтор', () => {
  const pushup = analyzer();
  const vertical = makePose();
  vertical[27].x = vertical[11].x;
  assert.equal(pushup.update(vertical, 0).currentPhase, PHASE.WAITING);
  const tiny = makePose();
  tiny[13] = { ...tiny[11] };
  assert.equal(pushup.update(tiny, 100).currentPhase, PHASE.WAITING);
  const front = both();
  for (const index of [12, 14, 16, 24, 28]) front[index].y += 0.4;
  const result = pushup.update(front, 200);
  assert.equal(result.currentPhase, PHASE.WAITING);
  assert.match(result.feedbackMessage, /камеру сбоку/i);
  assert.equal(result.repCount, 0);
});

test('кулдаун не менее 800 мс, включая границу, сохраняется при resetTracking', () => {
  for (const [interval, expected] of [[799, 1], [800, 2], [801, 2]]) {
    const pushup = analyzer();
    assert.equal(fullRep(pushup, 0).repCount, 1); // t=400
    pushup.resetTracking();
    const end = 400 + interval;
    feed(pushup, {}, end - 300);
    feed(pushup, { angle: 90 }, end - 200);
    feed(pushup, { angle: 120 }, end - 100);
    const result = feed(pushup, {}, end);
    assert.equal(result.repCount, expected, String(interval));
    if (interval < 800) assert.match(result.feedbackMessage, /0,8 секунды/);
  }
});

test('пропуск более секунды и изменение размера отменяют попытку, но не счётчик', () => {
  const pushup = analyzer();
  assert.equal(fullRep(pushup, 0).repCount, 1);
  feed(pushup, { angle: 90 }, 500);
  assert.equal(feed(pushup, {}, 1501).repCount, 1);
  feed(pushup, { angle: 90 }, 1600);
  pushup.setFrameSize(1280, 720);
  assert.equal(feed(pushup, { width: 1280, height: 720 }, 1700).repCount, 1);
  assert.equal(fullRep(pushup, 1800, { width: 1280, height: 720 }).repCount, 2);
});

test('timestamp монотонен и после отмены попытки; reset обнуляет счёт, снимки и часы', () => {
  const pushup = analyzer();
  assert.equal(fullRep(pushup, 0).repCount, 1);
  pushup.resetTracking();
  assert.throws(() => feed(pushup, {}, 399), RangeError);
  assert.throws(() => feed(pushup, {}, 400), RangeError);
  assert.equal(feed(pushup, {}, 401).repCount, 1);
  pushup.reset();
  assert.equal(pushup.summaryAttempt, null);
  assert.equal(feed(pushup, {}, 0).repCount, 0);
  assert.throws(() => pushup.setFrameSize(0, 600), TypeError);
  assert.throws(() => new PushUpAnalyzer({ maxFrameGapMs: 0 }), TypeError);
});

test('незасчитанное неполное разгибание попадает в разбор, но не загрязняет следующий повтор', () => {
  const pushup = analyzer();
  const stats = trackWorkout(pushup, 'pushup');
  feed(pushup, {}, 0);
  feed(pushup, { angle: 90 }, 100);
  feed(pushup, { angle: 145 }, 200);
  assert.equal(feed(pushup, { angle: 140 }, 300).repCount, 0);
  assert.equal(fullRep(pushup, 400).repCount, 1);
  const result = stats.snapshot(1000, 1);
  assert.equal(result.cleanReps, 1);
  assert.equal(result.scorePercent, 100);
  assert.deepEqual(result.errors.map(({ name, count }) => [name, count]), [[ERROR.SHORT_TOP, 1]]);
});

test('итоги учитывают замечание один раз, отдельно от незасчитанной попытки и чистого повтора', () => {
  const pushup = analyzer();
  const stats = trackWorkout(pushup, 'pushup');
  feed(pushup, {}, 0);
  feed(pushup, { angle: 130, body: 140 }, 100);
  feed(pushup, { angle: 90, body: 140 }, 200);
  const corrected = feed(pushup, { angle: 120, body: 180 }, 300);
  assert.ok(!corrected.currentErrors.includes(ERROR.HIP_SAG));
  assert.equal(corrected.statusColor, 'green');
  assert.equal(feed(pushup, {}, 400).repCount, 1);
  assert.ok(Object.isFrozen(pushup.summaryAttempt));
  assert.ok(Object.isFrozen(pushup.summaryAttempt.errors));
  feed(pushup, { angle: 110 }, 500);
  feed(pushup, { angle: 120 }, 600);
  assert.equal(feed(pushup, {}, 700).repCount, 1); // неглубокая попытка
  assert.equal(fullRep(pushup, 1200).repCount, 2);
  feed(pushup, {}, 1700); // старое событие не учитывается повторно
  const result = stats.snapshot(2000, 2);
  assert.equal(result.flaggedReps, 1);
  assert.equal(result.cleanReps, 1);
  assert.equal(result.unknownReps, 0);
  assert.equal(result.scorePercent, 50);
  assert.deepEqual(result.errors.map(({ name, count }) => [name, count]), [[ERROR.HIP_SAG, 1], [ERROR.SHALLOW, 1]]);
  assertAllRecommendations('pushup', ERROR);
});
