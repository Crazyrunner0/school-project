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
const { PushUpAnalyzer, PUSHUP_PHASE: PHASE, PUSHUP_ERROR: ERROR, PUSHUP_WARNING: WARNING } =
  await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

// Сначала строим углы в пикселях, а затем нормируем отдельно по ширине и высоте.
function makePose({ angle = 170, body = 180, side = 'left', mirrored = false,
  width = 1000, height = 600, visibility = 1, shiftX = 0, shiftY = 0 } = {}) {
  const points = Array.from({ length: 33 }, () => ({ x: NaN, y: NaN, visibility: 0 }));
  const ids = side === 'left' ? [11, 13, 15, 23, 27, 29] : [12, 14, 16, 24, 28, 30];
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
  for (const [index, point] of ids.map((id, i) => [id, [shoulder, elbow, wrist, hip, ankle, ankle][i]])) {
    const x = point.x + shiftX;
    points[index] = { x: (mirrored ? width - x : x) / width, y: (point.y + shiftY) / height,
      visibility, presence: visibility };
  }
  return points;
}

function both(left = {}, right = {}) {
  const a = makePose({ side: 'left', ...left });
  const b = makePose({ side: 'right', shiftX: 8, ...right });
  for (const index of [12, 14, 16, 24, 28, 30]) a[index] = b[index];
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
  assert.deepEqual(Object.keys(result), ['repCount', 'currentPhase', 'currentErrors', 'currentWarnings',
    'isClean', 'measurementReliable', 'feedbackMessage', 'statusColor', 'highlightedPoints']);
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
  assert.equal(result.isClean, true);
  assert.equal(pushup.minimumElbowAngle, 180);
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

for (const bottom of [92, 99.99, 100, 100.01, 110]) {
  test(`глубина по минимуму и включительная граница 100°: ${bottom}°`, () => {
    const pushup = analyzer();
    feed(pushup, {}, 0);
    const low = feed(pushup, { angle: bottom }, 100);
    assert.equal(low.currentPhase, bottom <= 100 ? PHASE.BOTTOM : PHASE.DESCENDING);
    assert.ok(!low.currentErrors.includes(ERROR.SHALLOW));
    assert.equal(low.isClean, null);
    const up = feed(pushup, { angle: 130 }, 200);
    assert.ok(!up.currentErrors.includes(ERROR.SHALLOW));
    const result = feed(pushup, {}, 300);
    assert.equal(result.repCount, bottom <= 100 ? 1 : 0);
    assert.equal(result.currentErrors.includes(ERROR.SHALLOW), bottom > 100);
    assert.equal(result.isClean, bottom <= 100 ? true : null);
    assert.ok(Math.abs(pushup.summaryAttempt.minimumAngle - bottom) < 1e-8);
    assert.equal(pushup.minimumElbowAngle, 180);
    if (bottom > 100) assert.match(result.feedbackMessage, /Отжимайтесь глубже.*не засчитан/i);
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
  assert.ok(!feed(pushup, { angle: 120 }, 200).currentErrors.includes(ERROR.SHALLOW));
  const low = feed(pushup, { angle: 99 }, 300);
  assert.equal(low.currentPhase, PHASE.BOTTOM);
  assert.ok(!low.currentErrors.includes(ERROR.SHALLOW));
  assert.equal(feed(pushup, {}, 400).repCount, 1);
  assert.deepEqual(pushup.summaryAttempt.errors, []);
});

test('недостаточная глубина выявляется только по минимуму при возврате наверх', () => {
  const pushup = analyzer();
  feed(pushup, {}, 0);
  const down = feed(pushup, { angle: 110 }, 100);
  assert.ok(!down.currentErrors.includes(ERROR.SHALLOW));
  const up = feed(pushup, { angle: 115 }, 200);
  assert.equal(up.currentPhase, PHASE.ASCENDING);
  assert.ok(!up.currentErrors.includes(ERROR.SHALLOW));
  const finish = feed(pushup, {}, 300);
  assert.ok(finish.currentErrors.includes(ERROR.SHALLOW));
  assert.match(finish.feedbackMessage, /Отжимайтесь глубже/);
  assert.equal(finish.repCount, 0);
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
  assert.ok(!feed(pushup, { angle: 120 }, 799).currentWarnings.includes(WARNING.SHORT_TOP));
  const pause = feed(pushup, { angle: 120 }, 800);
  assert.ok(pause.currentWarnings.includes(WARNING.SHORT_TOP));
  assert.ok(!pause.currentErrors.includes(ERROR.SHORT_TOP));
  assert.equal(pause.statusColor, 'yellow');
  assert.ok(!feed(pushup, { angle: 130 }, 850).currentWarnings.includes(WARNING.SHORT_TOP));
  const finish = feed(pushup, {}, 900);
  assert.equal(finish.repCount, 1);
  assert.equal(finish.isClean, true);
  assert.equal(finish.statusColor, 'yellow');
  assert.ok(finish.currentWarnings.includes(WARNING.SHORT_TOP));
  assert.deepEqual(pushup.summaryAttempt.errors, []);
  assert.equal(stats.snapshot(1000, 1).cleanReps, 1);
});

for (const [body, expected] of [
  [140, ERROR.HIP_SAG], [144.99, ERROR.HIP_SAG], [145, null],
  [150, null], [158, null], [160, null], [180, null], [195, null],
  [195.01, ERROR.HIP_HIGH], [210, ERROR.HIP_HIGH]
]) {
  test(`ориентированный угол плечо–таз–пятка ${body}°: ${expected ?? 'допустим'}`, () => {
    for (const mirrored of [false, true]) {
      const pushup = analyzer();
      let result;
      for (let frame = 0; frame < 6; frame++) {
        result = feed(pushup, { body, mirrored }, frame * 100);
        assert.deepEqual(result.currentErrors, frame === 5 && expected ? [expected] : [], `${body}, frame=${frame}`);
      }
      assert.equal(result.statusColor, expected ? 'red' : 'green');
      if (expected) {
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
      let sag;
      for (let frame = 0; frame < 6; frame++) sag = feed(pushup, { side, mirrored, width, height, body: 140 }, 500 + frame * 100);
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

test('потеря обязательной точки или обеих точек стопы отменяет попытку', () => {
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
      if (index === 27) mutate(bad[29]); // ни пятка, ни лодыжка не доступны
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
  vertical[27].x = vertical[29].x = vertical[11].x;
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

test('итоги учитывают подтверждённое замечание один раз и не загрязняют следующий повтор', () => {
  const pushup = analyzer();
  const stats = trackWorkout(pushup, 'pushup');
  feed(pushup, {}, 0);
  for (const [i, angle] of [130, 120, 110, 100, 95, 90].entries()) {
    const result = feed(pushup, { angle, body: 140 }, 100 + i * 100);
    assert.equal(result.currentErrors.includes(ERROR.HIP_SAG), i === 5);
  }
  const corrected = feed(pushup, { angle: 120, body: 180 }, 700);
  assert.ok(!corrected.currentErrors.includes(ERROR.HIP_SAG));
  assert.equal(corrected.statusColor, 'green');
  const first = feed(pushup, {}, 800);
  assert.equal(first.repCount, 1);
  assert.equal(first.isClean, false);
  assert.ok(Object.isFrozen(pushup.summaryAttempt));
  assert.ok(Object.isFrozen(pushup.summaryAttempt.errors));
  feed(pushup, { angle: 110 }, 900);
  feed(pushup, { angle: 120 }, 1000);
  assert.equal(feed(pushup, {}, 1100).repCount, 1); // неглубокая попытка
  const second = fullRep(pushup, 1600);
  assert.equal(second.repCount, 2);
  assert.equal(second.isClean, true);
  feed(pushup, {}, 2100); // старое событие не учитывается повторно
  const result = stats.snapshot(2500, 2);
  assert.equal(result.flaggedReps, 1);
  assert.equal(result.cleanReps, 1);
  assert.equal(result.unknownReps, 0);
  assert.equal(result.scorePercent, 50);
  assert.deepEqual(result.errors.map(({ name, count }) => [name, count]), [[ERROR.HIP_SAG, 1], [ERROR.SHALLOW, 1]]);
  assertAllRecommendations('pushup', ERROR);
});

test('одно- и двухкадровые нарушения игнорируются; смена направления и корректный кадр сбрасывают счётчик', () => {
  const pushup = analyzer();
  const stats = trackWorkout(pushup, 'pushup');
  feed(pushup, {}, 0);
  feed(pushup, { angle: 130, body: 140 }, 100);
  feed(pushup, { angle: 110, body: 140 }, 200);
  feed(pushup, { angle: 100, body: 158 }, 300);
  for (let i = 0; i < 5; i++) {
    assert.ok(!feed(pushup, { angle: 95, body: 140 }, 400 + 100 * i).currentErrors.includes(ERROR.HIP_SAG));
  }
  assert.ok(!feed(pushup, { angle: 95, body: 210 }, 900).currentErrors.includes(ERROR.HIP_HIGH));
  for (let i = 0; i < 5; i++) {
    assert.ok(!feed(pushup, { angle: 95, body: 140 }, 1000 + 100 * i).currentErrors.includes(ERROR.HIP_SAG));
  }
  const finish = feed(pushup, { angle: 170, body: 180 }, 1500);
  assert.equal(finish.repCount, 1);
  assert.equal(finish.isClean, true);
  assert.deepEqual(stats.snapshot(2000, 1).errors, []);
  assert.equal(stats.snapshot(2000, 1).cleanReps, 1);
});

test('пропуск пятки прерывает серию, явно помечает лодыжку и не подтверждает чистоту', () => {
  const pushup = analyzer();
  const stats = trackWorkout(pushup, 'pushup');
  feed(pushup, {}, 0);
  for (let i = 0; i < 5; i++) feed(pushup, { angle: i ? 90 : 130, body: 140 }, 100 + 100 * i);
  const missingHeel = makePose({ angle: 90, body: 140 });
  missingHeel[29].visibility = 0.1;
  let result = pushup.update(missingHeel, 600);
  assert.ok(result.currentWarnings.includes(WARNING.HEEL_NOT_VISIBLE));
  assert.deepEqual(result.currentErrors, []);
  assert.equal(result.measurementReliable, false);
  assert.equal(result.statusColor, 'yellow');
  assert.match(result.feedbackMessage, /Пятка не видна.*лодыжке/i);
  assert.equal(pushup.getDebugMeasurements().bodyReference, 'ankle');
  for (let i = 0; i < 5; i++) {
    result = feed(pushup, { angle: 90, body: 140 }, 700 + 100 * i);
    assert.ok(!result.currentErrors.includes(ERROR.HIP_SAG));
  }
  result = feed(pushup, { angle: 170, body: 180 }, 1200);
  assert.equal(result.repCount, 1);
  assert.equal(result.isClean, null);
  assert.equal(stats.snapshot(1500, 1).unknownReps, 1);
  assert.equal(stats.snapshot(1500, 1).cleanReps, 0);
});

test('угол действительно использует пятку, а не лодыжку; лодыжка необязательна при видимой пятке', () => {
  const pushup = analyzer();
  const pose = makePose({ body: 140 });
  pose[27] = { x: 0.75, y: 0.1, visibility: 1, presence: 1 }; // другой угол по лодыжке
  let result;
  for (let i = 0; i < 6; i++) result = pushup.update(pose, i * 100);
  assert.ok(result.currentErrors.includes(ERROR.HIP_SAG));
  const measurement = pushup.getDebugMeasurements();
  assert.equal(measurement.bodyReference, 'heel');
  assert.ok(Math.abs(measurement.directedBodyAngle - 140) < 1e-8);
  pushup.resetTracking();
  pose[27].visibility = 0;
  assert.equal(pushup.update(pose, 600).currentPhase, PHASE.TOP);
  assert.equal(pushup.getDebugMeasurements().bodyReference, 'heel');
});

test('resetTracking сбрасывает последовательность отклонения и минимум, сохраняя счёт', () => {
  const pushup = analyzer();
  feed(pushup, {}, 0);
  for (let i = 0; i < 5; i++) {
    assert.ok(!feed(pushup, { angle: i ? 90 : 130, body: 140 }, 100 + 100 * i).currentErrors.includes(ERROR.HIP_SAG));
  }
  pushup.resetTracking();
  assert.equal(pushup.minimumElbowAngle, 180);
  for (let i = 0; i < 5; i++) {
    assert.ok(!feed(pushup, { angle: 170, body: 140 }, 600 + 100 * i).currentErrors.includes(ERROR.HIP_SAG));
  }
  assert.ok(feed(pushup, { angle: 170, body: 140 }, 1100).currentErrors.includes(ERROR.HIP_SAG));
  assert.equal(pushup.repCount, 0);
});

test('подсказка о плато становится ошибкой лишь при незавершённом развороте и не дублируется', () => {
  const pushup = analyzer();
  feed(pushup, {}, 0);
  feed(pushup, { angle: 90 }, 100);
  feed(pushup, { angle: 120 }, 200);
  const pause = feed(pushup, { angle: 120 }, 800);
  assert.ok(pause.currentWarnings.includes(WARNING.SHORT_TOP));
  assert.ok(!pause.currentErrors.includes(ERROR.SHORT_TOP));
  const reversal = feed(pushup, { angle: 115 }, 900);
  assert.ok(reversal.currentErrors.includes(ERROR.SHORT_TOP));
  assert.ok(!reversal.currentWarnings.includes(WARNING.SHORT_TOP));
  assert.ok(!pushup.summaryAttempt.warnings.includes(WARNING.SHORT_TOP));
  assert.equal(reversal.repCount, 0);
});
