import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { trackWorkout, assertAllRecommendations } from './helpers/workoutAnalytics.mjs';

// Тестируем браузерные ES-модули без package.json, сервера и сборки.
const geometrySource = await readFile(new URL('../geometry.js', import.meta.url));
const geometryUrl = `data:text/javascript;base64,${geometrySource.toString('base64')}`;
const analyzerSource = (await readFile(new URL('../analyzer.js', import.meta.url), 'utf8'))
  .replace("'./geometry.js'", `'${geometryUrl}'`);
const analyzerUrl = `data:text/javascript;base64,${Buffer.from(analyzerSource).toString('base64')}`;
const { SquatAnalyzer, SQUAT_PHASE: PHASE, SQUAT_ERROR: ERROR, SQUAT_WARNING: WARNING } = await import(analyzerUrl);

// Создаём две ноги с заданными углами; все координаты заданы в масштабе высоты кадра.
function makePose(angle, {
  leftAngle = angle,
  rightAngle = angle,
  knees = [0.35, 0.65],
  ankles = [0.35, 0.65],
  lean = 0,
  footDirection = 1,
  width = 1,
  height = 1
} = {}) {
  const points = Array.from({ length: 33 }, () => ({ x: NaN, y: NaN, visibility: 0 }));
  const sides = [
    { shoulder: 11, hip: 23, knee: 25, ankle: 27, heel: 29, toe: 31 },
    { shoulder: 12, hip: 24, knee: 26, ankle: 28, heel: 30, toe: 32 }
  ];
  function set(index, x, y) {
    points[index] = { x: x * height / width, y, visibility: 1, presence: 1 };
  }
  sides.forEach((side, index) => {
    const kneeX = knees[index];
    const ankleX = ankles[index];
    const kneeY = 0.55;
    const ankleY = 0.75;
    const direction = Math.atan2(ankleY - kneeY, ankleX - kneeX)
      + [leftAngle, rightAngle][index] * Math.PI / 180;
    const hipX = kneeX + 0.2 * Math.cos(direction);
    const hipY = kneeY + 0.2 * Math.sin(direction);
    const leanRadians = lean * Math.PI / 180;
    set(side.knee, kneeX, kneeY);
    set(side.ankle, ankleX, ankleY);
    set(side.hip, hipX, hipY);
    set(side.shoulder, hipX + 0.2 * Math.sin(leanRadians), hipY - 0.2 * Math.cos(leanRadians));
    set(side.heel, ankleX - footDirection * 0.05, 0.8);
    set(side.toe, ankleX + footDirection * 0.05, 0.8);
  });
  return points;
}

function feed(analyzer, angle, options) {
  return analyzer.update(makePose(angle, options));
}

function withAnalyzer(view = 'front') {
  return new SquatAnalyzer({ view });
}

function reachBottom(analyzer, angle) {
  feed(analyzer, 175);
  feed(analyzer, 130);
  feed(analyzer, angle);
  return feed(analyzer, angle + 4);
}

function mirror(pose) {
  return pose.map((point) => ({ ...point, x: 1 - point.x }));
}

test('строгие границы верха и спуска, включительная глубина 100° и полный цикл приседания', () => {
  const analyzer = withAnalyzer();
  let result = analyzer.update(makePose(90));
  assert.deepEqual(Object.keys(result), ['repCount', 'currentPhase', 'currentErrors', 'currentWarnings',
    'isClean', 'measurementReliable', 'feedbackMessage']);
  assert.equal(result.currentPhase, PHASE.WAITING);
  assert.equal(result.repCount, 0);
  assert.equal(feed(analyzer, 145).currentPhase, PHASE.WAITING);
  assert.equal(feed(analyzer, 145.01).currentPhase, PHASE.STANDING);
  assert.equal(feed(analyzer, 135).currentPhase, PHASE.STANDING);
  assert.equal(feed(analyzer, 134.99).currentPhase, PHASE.DESCENDING);
  assert.equal(feed(analyzer, 100).currentPhase, PHASE.BOTTOM);
  assert.equal(feed(analyzer, 99.99).currentPhase, PHASE.BOTTOM);
  result = feed(analyzer, 145);
  assert.equal(result.currentPhase, PHASE.ASCENDING);
  assert.equal(result.repCount, 0);
  result = feed(analyzer, 145.01);
  assert.equal(result.currentPhase, PHASE.STANDING);
  assert.equal(result.repCount, 1);
  assert.equal(feed(analyzer, 175).repCount, 1);

  // Низ наблюдался, хотя все промежуточные кадры пропущены.
  assert.equal(feed(analyzer, 95).currentPhase, PHASE.BOTTOM);
  assert.equal(feed(analyzer, 146).repCount, 2);
  assert.equal(feed(analyzer, 175).repCount, 2);
});

test('нижняя точка подтверждается сразу при угле меньше 100°, без ожидания разворота', () => {
  const analyzer = withAnalyzer();
  feed(analyzer, 175);
  feed(analyzer, 130);
  for (let i = 0; i < 6; i += 1) {
    const result = feed(analyzer, 89);
    assert.equal(result.currentPhase, PHASE.BOTTOM);
    assert.equal(result.repCount, 0);
    assert.match(result.feedbackMessage, /целевая глубина/i);
  }
  assert.equal(feed(analyzer, 93).currentPhase, PHASE.ASCENDING);
  assert.equal(feed(analyzer, 175).repCount, 1);
});

test('глубина ≤100° и недосед определяются по минимуму только на финише', () => {
  for (const angle of [101, 100.01, 100, 99.99, 92, 80]) {
    const analyzer = withAnalyzer();
    feed(analyzer, 175);
    feed(analyzer, 130);
    const low = feed(analyzer, angle);
    const shallow = angle > 100;
    assert.equal(low.currentPhase, shallow ? PHASE.DESCENDING : PHASE.BOTTOM, `низ ${angle}`);
    assert.equal(low.currentErrors.includes(ERROR.SHALLOW), false);
    assert.equal(low.isClean, null); // до окончания повтор не классифицирован
    const result = feed(analyzer, 175);
    assert.equal(result.repCount, 1, `зачёт ${angle}`);
    assert.equal(result.currentErrors.includes(ERROR.SHALLOW), shallow, `недосед ${angle}`);
    assert.equal(result.isClean, !shallow);
    assert.ok(Math.abs(analyzer.summaryAttempt.minimumAngle - angle) < 1e-8);
    assert.equal(analyzer.minimumKneeAngle, 180);
  }
});

test('недосед засчитывается с замечанием даже при пропущенном кадре подъёма', () => {
  const analyzer = withAnalyzer();
  feed(analyzer, 175);
  feed(analyzer, 130);
  let result = feed(analyzer, 175);
  assert.equal(result.repCount, 1);
  assert.equal(result.currentPhase, PHASE.STANDING);
  assert.ok(result.currentErrors.includes(ERROR.SHALLOW));
  assert.equal(result.isClean, false);
  assert.match(result.feedbackMessage, /Повтор засчитан.*Недосед/i);
  result = feed(analyzer, 175);
  assert.equal(result.repCount, 1);
  assert.ok(!result.currentErrors.includes(ERROR.SHALLOW));
  assert.match(result.feedbackMessage, /Недосед/i);
  result = feed(analyzer, 130);
  assert.doesNotMatch(result.feedbackMessage, /Недосед/i);
});

test('глубина после неглубокого плато подтверждается даже без разворота на 3°', () => {
  const analyzer = withAnalyzer();
  feed(analyzer, 146);
  feed(analyzer, 130);
  for (let i = 0; i < 6; i += 1) feed(analyzer, 100.1);
  assert.equal(analyzer.currentPhase, PHASE.ASCENDING);
  assert.equal(feed(analyzer, 99.99).currentPhase, PHASE.BOTTOM);
  assert.equal(feed(analyzer, 146).repCount, 1);
});

test('недосед можно исправить до возвращения в стойку; дрожание не начинает повтор заново', () => {
  const analyzer = withAnalyzer();
  feed(analyzer, 175);
  feed(analyzer, 130);
  for (let i = 0; i < 6; i += 1) feed(analyzer, 110);
  assert.equal(analyzer.currentPhase, PHASE.ASCENDING); // плато без глубины
  assert.equal(feed(analyzer, 109).currentPhase, PHASE.ASCENDING);
  assert.equal(feed(analyzer, 108).currentPhase, PHASE.ASCENDING);
  assert.equal(feed(analyzer, 106).currentPhase, PHASE.DESCENDING);
  assert.equal(feed(analyzer, 110).currentPhase, PHASE.ASCENDING);
  feed(analyzer, 115);
  feed(analyzer, 120);
  feed(analyzer, 119);
  feed(analyzer, 118);
  assert.equal(feed(analyzer, 116).currentPhase, PHASE.DESCENDING);
  const bottom = feed(analyzer, 80);
  assert.equal(bottom.currentPhase, PHASE.BOTTOM);
  assert.ok(!bottom.currentErrors.includes(ERROR.SHALLOW));
  assert.match(bottom.feedbackMessage, /целевая глубина/i);
  feed(analyzer, 110);
  assert.equal(feed(analyzer, 175).repCount, 1);
});

test('наклон до 50° допустим; 50–52° мягкое предупреждение, >52° — после шести кадров', () => {
  const analyzer = withAnalyzer();
  for (const lean of [0, 45, 50]) {
    const result = feed(analyzer, 175, { lean });
    assert.ok(!result.currentErrors.includes(ERROR.BACK_LEAN), String(lean));
    assert.ok(!result.currentWarnings.includes(WARNING.BACK_LEAN), String(lean));
  }
  for (const lean of [50.01, 51, 52]) {
    const result = feed(analyzer, 175, { lean });
    assert.ok(!result.currentErrors.includes(ERROR.BACK_LEAN), String(lean));
    assert.ok(result.currentWarnings.includes(WARNING.BACK_LEAN), String(lean));
  }
  for (let frame = 1; frame <= 6; frame += 1) {
    const result = feed(analyzer, 175, { lean: 52.01 });
    assert.equal(result.currentErrors.includes(ERROR.BACK_LEAN), frame === 6, `кадр ${frame}`);
    assert.ok(!result.currentWarnings.includes(WARNING.BACK_LEAN));
  }
  assert.ok(!feed(analyzer, 175, { lean: 50 }).currentErrors.includes(ERROR.BACK_LEAN));
  const pose = makePose(175);
  for (const index of [11, 12, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32]) pose[index].z = 0;
  pose[11].z = 0.3;
  for (let frame = 1; frame <= 6; frame += 1) {
    const result = analyzer.update(pose);
    assert.equal(result.currentErrors.includes(ERROR.BACK_LEAN), frame === 6);
  }
  pose[11].visibility = 0.49;
  assert.ok(!analyzer.update(pose).currentErrors.includes(ERROR.BACK_LEAN));
});

test('фронтальный вид: завал к центру, допуск и зеркальное отображение', () => {
  const inward = makePose(110, { knees: [0.42, 0.58], ankles: [0.35, 0.65] });
  const analyzer = withAnalyzer();
  feed(analyzer, 175);
  let result = analyzer.update(inward);
  assert.ok(result.currentErrors.includes(ERROR.KNEES_INWARD));
  assert.ok(!result.currentWarnings.includes(WARNING.KNEE_PAST_TOE));
  result = analyzer.update(mirror(inward));
  assert.ok(result.currentErrors.includes(ERROR.KNEES_INWARD));
  result = feed(analyzer, 110, { knees: [0.33, 0.67], ankles: [0.35, 0.65] });
  assert.ok(!result.currentErrors.includes(ERROR.KNEES_INWARD));
  result = feed(analyzer, 110, { knees: [0.379, 0.621], ankles: [0.35, 0.65] });
  assert.ok(!result.currentErrors.includes(ERROR.KNEES_INWARD));
});

test('подтверждённый наклон, колени и итоговый недосед доступны раздельно', () => {
  const analyzer = withAnalyzer('front');
  feed(analyzer, 175);
  const options = { knees: [0.42, 0.58], ankles: [0.35, 0.65], lean: 60 };
  let result;
  for (const angle of [130, 120, 115, 110, 111, 114]) result = feed(analyzer, angle, options);
  assert.equal(result.currentPhase, PHASE.ASCENDING);
  assert.ok(!result.currentErrors.includes(ERROR.SHALLOW));
  assert.ok(result.currentErrors.includes(ERROR.BACK_LEAN));
  assert.ok(result.currentErrors.includes(ERROR.KNEES_INWARD));
  result = feed(analyzer, 175, options);
  assert.ok(result.currentErrors.includes(ERROR.SHALLOW));
  assert.ok(result.currentErrors.includes(ERROR.BACK_LEAN));
  assert.ok(result.currentErrors.includes(ERROR.KNEES_INWARD));
  assert.match(result.feedbackMessage, /наклон корпуса/i);
});

test('боковой вид: сравнение колена с носком с учётом направления стопы и допуска', () => {
  const analyzer = withAnalyzer('side');
  feed(analyzer, 175);
  const pastToe = makePose(110, { knees: [0.42, 0.72], ankles: [0.35, 0.65] });
  let result = analyzer.update(pastToe);
  assert.ok(result.currentWarnings.includes(WARNING.KNEE_PAST_TOE));
  assert.ok(!result.currentErrors.includes(ERROR.KNEES_INWARD));
  result = analyzer.update(mirror(pastToe));
  assert.ok(result.currentWarnings.includes(WARNING.KNEE_PAST_TOE));
  result = feed(analyzer, 110, { knees: [0.404, 0.704], ankles: [0.35, 0.65] });
  assert.ok(!result.currentWarnings.includes(WARNING.KNEE_PAST_TOE));
  result = feed(analyzer, 110, { knees: [0.406, 0.706], ankles: [0.35, 0.65] });
  assert.ok(result.currentWarnings.includes(WARNING.KNEE_PAST_TOE));

  const unavailable = makePose(110);
  unavailable[29].presence = 0;
  unavailable[30].visibility = 0;
  result = analyzer.update(unavailable);
  assert.ok(!result.currentWarnings.includes(WARNING.KNEE_PAST_TOE));
  assert.match(result.feedbackMessage, /стопы и пятки/i);
});

test('HUD выделяет только сторону корпуса после шести последовательных кадров', () => {
  const analyzer = withAnalyzer();
  const pose = makePose(175);
  const radians = 60 * Math.PI / 180;
  pose[11].x = pose[23].x + 0.2 * Math.sin(radians);
  pose[11].y = pose[23].y - 0.2 * Math.cos(radians);
  for (let frame = 1; frame <= 6; frame += 1) {
    const result = analyzer.update(pose);
    assert.equal(result.currentErrors.includes(ERROR.BACK_LEAN), frame === 6);
    if (frame < 6) assert.deepEqual(analyzer.getHighlightedSegments(), []);
  }
  assert.deepEqual(analyzer.getHighlightedSegments(), [{ start: 11, end: 23, level: 'danger' }]);
  analyzer.update(null);
  assert.deepEqual(analyzer.getHighlightedSegments(), []);
});

test('HUD выделяет проверенное колено с предупреждением, сохраняя направление при зеркалировании', () => {
  const front = withAnalyzer('front');
  feed(front, 175);
  const inward = makePose(110, { knees: [0.42, 0.65], ankles: [0.35, 0.65] });
  assert.ok(front.update(inward).currentErrors.includes(ERROR.KNEES_INWARD));
  assert.deepEqual(front.getHighlightedSegments(), [{ start: 25, end: 27, level: 'warning' }]);
  assert.ok(front.update(mirror(inward)).currentErrors.includes(ERROR.KNEES_INWARD));
  assert.deepEqual(front.getHighlightedSegments(), [{ start: 25, end: 27, level: 'warning' }]);

  const side = withAnalyzer('side');
  feed(side, 175);
  const pastToe = makePose(110, { knees: [0.42, 0.65], ankles: [0.35, 0.65] });
  assert.ok(side.update(pastToe).currentWarnings.includes(WARNING.KNEE_PAST_TOE));
  assert.deepEqual(side.getHighlightedSegments(), [{ start: 25, end: 27, level: 'warning' }]);
  side.resetTracking();
  assert.deepEqual(side.getHighlightedSegments(), []);
});

test('HUD показывает недосед жёлтым только на финише и очищает после потери позы', () => {
  const analyzer = withAnalyzer('front');
  const ascent = reachBottom(analyzer, 110);
  assert.ok(!ascent.currentErrors.includes(ERROR.SHALLOW));
  const finish = feed(analyzer, 175);
  assert.ok(finish.currentErrors.includes(ERROR.SHALLOW));
  assert.deepEqual(analyzer.getHighlightedSegments(), [
    { start: 23, end: 25, level: 'warning' },
    { start: 25, end: 27, level: 'warning' },
    { start: 24, end: 26, level: 'warning' },
    { start: 26, end: 28, level: 'warning' }
  ]);
  analyzer.update([]);
  assert.deepEqual(analyzer.getHighlightedSegments(), []);
});

test('авторакурс выбирает фронтальный и боковой виды, промежуточный не делает вывод', () => {
  const auto = withAnalyzer('auto');
  feed(auto, 175);
  let result = feed(auto, 110, { knees: [0.32, 0.68], ankles: [0.25, 0.75] });
  assert.ok(result.currentErrors.includes(ERROR.KNEES_INWARD));

  const side = withAnalyzer('auto');
  feed(side, 175, { knees: [0.5, 0.51], ankles: [0.5, 0.51] });
  result = feed(side, 110, { knees: [0.57, 0.58], ankles: [0.5, 0.51] });
  assert.ok(result.currentWarnings.includes(WARNING.KNEE_PAST_TOE));

  const unknown = withAnalyzer('auto');
  feed(unknown, 175, { knees: [0.4, 0.5], ankles: [0.4, 0.5] });
  result = feed(unknown, 110, { knees: [0.47, 0.57], ankles: [0.4, 0.5] });
  assert.ok(!result.currentErrors.includes(ERROR.KNEES_INWARD));
  assert.ok(!result.currentWarnings.includes(WARNING.KNEE_PAST_TOE));
  assert.match(result.feedbackMessage, /ракурс не определён/i);
  unknown.setView('side');
  result = feed(unknown, 110, { knees: [0.47, 0.57], ankles: [0.4, 0.5] });
  assert.ok(result.currentWarnings.includes(WARNING.KNEE_PAST_TOE));
});

test('ненадёжные точки пропускаются, а угол усредняется по доступным коленям', () => {
  const analyzer = withAnalyzer();
  feed(analyzer, 175);
  feed(analyzer, 130);
  let result = analyzer.update(makePose(0, { leftAngle: 80, rightAngle: 130 }));
  assert.equal(result.currentPhase, PHASE.DESCENDING);
  result = analyzer.update(makePose(0, { leftAngle: 84, rightAngle: 134 }));
  assert.equal(result.currentPhase, PHASE.ASCENDING);
  assert.ok(!result.currentErrors.includes(ERROR.SHALLOW)); // среднее 105° до завершения не оценивается
  result = feed(analyzer, 175);
  assert.ok(result.currentErrors.includes(ERROR.SHALLOW));

  const oneSide = withAnalyzer();
  feed(oneSide, 175);
  const pose = makePose(90);
  pose[26].visibility = 0.49;
  result = oneSide.update(pose);
  assert.equal(result.currentPhase, PHASE.BOTTOM);
  pose[25].presence = 0.49;
  result = oneSide.update(pose);
  assert.match(result.feedbackMessage, /покажите камере/i);
});

test('потеря человека отменяет попытку сразу, а потеря суставов — после 10 кадров', () => {
  const analyzer = withAnalyzer();
  reachBottom(analyzer, 80);
  feed(analyzer, 110);
  assert.equal(feed(analyzer, 175).repCount, 1);
  feed(analyzer, 130);
  feed(analyzer, 85);
  const missingPoints = makePose(85);
  missingPoints[25].visibility = 0;
  missingPoints[26].visibility = 0;
  for (let i = 0; i < 9; i += 1) {
    const missing = analyzer.update(missingPoints);
    assert.equal(missing.currentPhase, PHASE.BOTTOM);
    assert.equal(missing.repCount, 1);
    assert.deepEqual(missing.currentErrors, []);
  }
  assert.equal(analyzer.update(missingPoints).currentPhase, PHASE.WAITING);
  assert.equal(feed(analyzer, 175).repCount, 1);
  feed(analyzer, 85);
  assert.equal(analyzer.update(null).currentPhase, PHASE.WAITING);
  assert.equal(feed(analyzer, 175).repCount, 1);
  feed(analyzer, 85);
  assert.equal(analyzer.update([]).currentPhase, PHASE.WAITING);
  assert.equal(feed(analyzer, 175).repCount, 1);
  analyzer.resetTracking();
  assert.equal(feed(analyzer, 175).repCount, 1);
  analyzer.reset();
  assert.equal(feed(analyzer, 175).repCount, 0);
});

test('коррекция пропорций кадра и изменение разрешения или ориентации', () => {
  const analyzer = new SquatAnalyzer({ view: 'front', videoWidth: 640, videoHeight: 360 });
  const frame = { width: 640, height: 360 };
  assert.equal(feed(analyzer, 175, frame).currentPhase, PHASE.STANDING);
  assert.equal(feed(analyzer, 130, frame).currentPhase, PHASE.DESCENDING);
  analyzer.setFrameSize(1280, 720);
  assert.equal(analyzer.currentPhase, PHASE.DESCENDING);
  analyzer.setFrameSize(720, 1280);
  assert.equal(analyzer.currentPhase, PHASE.WAITING);
  assert.throws(() => analyzer.setFrameSize(0, 720), TypeError);
  assert.throws(() => analyzer.setFrameSize(NaN, 720), TypeError);
  assert.throws(() => analyzer.setView('profile'), TypeError);
});

// Ошибки и предупреждения приседаний разделены и дедуплицируются по повторам.
test('аналитика: приседания, временные подсказки и завершённый недосед', () => {
  const exercise = withAnalyzer();
  const stats = trackWorkout(exercise, 'squat');
  for (const angle of [175, 130, 90, 94, 120, 175, 130, 110, 114, 140, 175]) feed(exercise, angle);
  const result = stats.snapshot(4000, exercise.repCount);
  assert.equal(exercise.repCount, 2);
  assert.equal(result.cleanReps, 1);
  assert.equal(result.flaggedReps, 1);
  assert.equal(result.scorePercent, 50);
  assert.equal(result.errors.find((item) => item.name === ERROR.SHALLOW)?.count, 1);
  assertAllRecommendations('squat', ERROR);
});


test('двухкадровый шум, нормальный кадр и сброс обрывают подтверждение наклона', () => {
  const a = withAnalyzer();
  const stats = trackWorkout(a, 'squat');
  feed(a, 175);
  feed(a, 130, { lean: 60 });
  feed(a, 110, { lean: 60 }); // два ошибочных кадра — шум
  feed(a, 100, { lean: 0 });
  for (let i = 0; i < 5; i++) {
    assert.ok(!feed(a, 95, { lean: 60 }).currentErrors.includes(ERROR.BACK_LEAN));
  }
  // Недостоверное плечо обеих сторон обрывает последовательность, но не FSM.
  const invalid = makePose(95, { lean: 60 });
  invalid[11].visibility = invalid[12].visibility = 0;
  assert.equal(a.update(invalid).measurementReliable, false);
  for (let i = 0; i < 5; i++) {
    assert.ok(!feed(a, 95, { lean: 60 }).currentErrors.includes(ERROR.BACK_LEAN));
  }
  assert.ok(feed(a, 95, { lean: 60 }).currentErrors.includes(ERROR.BACK_LEAN));
  const finish = feed(a, 175);
  assert.equal(finish.isClean, false);
  assert.equal(stats.snapshot(3000, 1).flaggedReps, 1);
  feed(a, 130, { lean: 60 });
  a.resetTracking();
  feed(a, 175);
  feed(a, 130, { lean: 60 });
  const clean = feed(a, 95);
  assert.ok(!clean.currentErrors.includes(ERROR.BACK_LEAN));
});

test('мягкое замечание не влияет на чистоту и не попадает в итоговые ошибки', () => {
  const a = withAnalyzer('front');
  const stats = trackWorkout(a, 'squat');
  feed(a, 175);
  const down = feed(a, 130, { lean: 51 });
  assert.deepEqual(down.currentErrors, []);
  assert.ok(down.currentWarnings.includes(WARNING.BACK_LEAN));
  feed(a, 92, { lean: 51 });
  feed(a, 110, { lean: 51 });
  const finish = feed(a, 175, { lean: 51 });
  assert.equal(finish.repCount, 1);
  assert.equal(finish.isClean, true);
  assert.ok(finish.currentWarnings.includes(WARNING.BACK_LEAN));
  assert.ok(Object.isFrozen(a.summaryAttempt.warnings));
  const result = stats.snapshot(1500, 1);
  assert.equal(result.cleanReps, 1);
  assert.equal(result.flaggedReps, 0);
  assert.equal(result.scorePercent, 100);
  assert.deepEqual(result.errors, []);
});

test('после недоседа следующий чистый повтор не наследует ошибку и минимум', () => {
  const a = withAnalyzer();
  const stats = trackWorkout(a, 'squat');
  for (const angle of [175, 130, 110, 120, 175]) feed(a, angle);
  assert.equal(a.minimumKneeAngle, 180);
  for (const angle of [130, 92, 105, 175]) feed(a, angle);
  assert.equal(a.summaryAttempt.isClean, true);
  assert.ok(Math.abs(a.summaryAttempt.minimumAngle - 92) < 1e-8);
  const result = stats.snapshot(2500, 2);
  assert.equal(result.flaggedReps, 1);
  assert.equal(result.cleanReps, 1);
  assert.equal(result.scorePercent, 50);
  assert.deepEqual(result.errors.map(({ name, count }) => [name, count]), [[ERROR.SHALLOW, 1]]);
});

test('смешанные 2D/3D, пропуск или смена видимых сторон не создают гарантированно чистый повтор', () => {
  for (const mutate of [
    (pose) => { pose[25].visibility = pose[26].visibility = 0; },
    (pose) => { pose[11].visibility = pose[12].visibility = 0; },
    (pose) => { pose[25].visibility = 0; },
    (pose) => { pose[23].z = 0; pose[24].z = 0; }
  ]) {
    const a = withAnalyzer();
    const stats = trackWorkout(a, 'squat');
    feed(a, 175);
    feed(a, 130);
    const invalid = makePose(90);
    mutate(invalid);
    a.update(invalid);
    feed(a, 90);
    const finish = feed(a, 175);
    assert.equal(finish.repCount, 1);
    assert.equal(finish.isClean, null);
    const result = stats.snapshot(2000, 1);
    assert.equal(result.cleanReps, 0);
    assert.equal(result.unknownReps, 1);
    assert.equal(result.scorePercent, null);
  }
});

test('подтверждение наклона не склеивает стороны и сбрасывается при resetTracking', () => {
  const a = withAnalyzer();
  const oneBadSide = (badIndex) => {
    const pose = makePose(175, { lean: 60 });
    const goodIndex = 1 - badIndex;
    const shoulder = [11, 12][goodIndex], hip = [23, 24][goodIndex];
    pose[shoulder].x = pose[hip].x;
    pose[shoulder].y = pose[hip].y - 0.2;
    return pose;
  };
  for (let i = 0; i < 5; i++) assert.ok(!a.update(oneBadSide(0)).currentErrors.includes(ERROR.BACK_LEAN));
  for (let i = 0; i < 5; i++) assert.ok(!a.update(oneBadSide(1)).currentErrors.includes(ERROR.BACK_LEAN));
  a.resetTracking();
  for (let i = 0; i < 5; i++) assert.ok(!a.update(oneBadSide(1)).currentErrors.includes(ERROR.BACK_LEAN));
  assert.ok(a.update(oneBadSide(1)).currentErrors.includes(ERROR.BACK_LEAN));
});

test('подсказка о колене впереди носка остаётся предупреждением в полном чистом повторе', () => {
  const a = withAnalyzer('side');
  const stats = trackWorkout(a, 'squat');
  const options = { knees: [0.42, 0.72], ankles: [0.35, 0.65] };
  feed(a, 175, options);
  const down = feed(a, 130, options);
  assert.ok(down.currentWarnings.includes(WARNING.KNEE_PAST_TOE));
  assert.ok(!down.currentErrors.includes(ERROR.KNEE_PAST_TOE));
  feed(a, 92, options);
  feed(a, 110, options);
  const finish = feed(a, 175, options);
  assert.equal(finish.isClean, true);
  assert.ok(finish.currentWarnings.includes(WARNING.KNEE_PAST_TOE));
  assert.equal(stats.snapshot(1000, 1).cleanReps, 1);
  assert.deepEqual(stats.snapshot(1000, 1).errors, []);
});

test('при потере выбранной стороны другая не подменяет угол и не создаёт ложную глубину', () => {
  const a = withAnalyzer();
  const stats = trackWorkout(a, 'squat');
  const leftOnly = (angle) => {
    const pose = makePose(angle);
    pose[26].visibility = 0;
    return pose;
  };
  a.update(leftOnly(175));
  a.update(leftOnly(130));
  const lostLeft = makePose(0, { leftAngle: 130, rightAngle: 80 });
  lostLeft[25].visibility = 0;
  const missing = a.update(lostLeft);
  assert.equal(missing.currentPhase, PHASE.DESCENDING);
  assert.equal(missing.measurementReliable, false);
  assert.equal(a.getDebugMeasurements().kneeAngle, null);
  assert.ok(Math.abs(a.minimumKneeAngle - 130) < 1e-8);

  const differentLeg = makePose(0, { leftAngle: 130, rightAngle: 80 });
  assert.equal(a.update(differentLeg).currentPhase, PHASE.DESCENDING);
  assert.ok(Math.abs(a.getDebugMeasurements().kneeAngle - 130) < 1e-8);
  const deep = makePose(0, { leftAngle: 92, rightAngle: 160 });
  assert.equal(a.update(deep).currentPhase, PHASE.BOTTOM);
  assert.ok(Math.abs(a.getDebugMeasurements().kneeAngle - 92) < 1e-8);
  const top = makePose(0, { leftAngle: 175, rightAngle: 80 });
  const finish = a.update(top);
  assert.equal(finish.repCount, 1);
  assert.equal(finish.isClean, null); // был пропущенный кадр выбранной стороны
  assert.equal(stats.snapshot(2000, 1).unknownReps, 1);
});

test('если в начале участвовали обе ноги, потеря одной приостанавливает вычисление среднего', () => {
  const a = withAnalyzer();
  feed(a, 175);
  feed(a, 130);
  const partial = makePose(90);
  partial[26].visibility = 0;
  const missing = a.update(partial);
  assert.equal(missing.currentPhase, PHASE.DESCENDING);
  assert.equal(missing.measurementReliable, false);
  assert.equal(a.getDebugMeasurements().kneeAngle, null);
  assert.ok(Math.abs(a.minimumKneeAngle - 130) < 1e-8);
  feed(a, 92);
  const finish = feed(a, 175);
  assert.equal(finish.repCount, 1);
  assert.equal(finish.isClean, null);
});

test('недостоверное плечо на одной из выбранных сторон обрывает серию наклона обеих сторон', () => {
  const a = withAnalyzer();
  feed(a, 175);
  for (let i = 0; i < 5; i++) {
    const result = feed(a, i ? 90 : 130, { lean: 60 });
    assert.ok(!result.currentErrors.includes(ERROR.BACK_LEAN));
  }
  const invalid = makePose(90, { lean: 60 });
  invalid[11].visibility = 0;
  assert.equal(a.update(invalid).measurementReliable, false);
  for (let i = 0; i < 5; i++) {
    assert.ok(!feed(a, 90, { lean: 60 }).currentErrors.includes(ERROR.BACK_LEAN));
  }
  assert.ok(feed(a, 90, { lean: 60 }).currentErrors.includes(ERROR.BACK_LEAN));
});
