import assert from 'node:assert/strict';
import test from 'node:test';
import { browserModuleUrls } from './helpers/moduleLoader.mjs';

const { debugUrl, analyzerUrl, factoryUrl } = await browserModuleUrls();
const { createDebugTelemetry } = await import(debugUrl);
const { SquatAnalyzer } = await import(analyzerUrl);
const { EXERCISES, createAnalyzer } = await import(factoryUrl);

function squatPose(leftAngle = 175, rightAngle = leftAngle) {
  const points = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, visibility: 1, presence: 1 }));
  for (const [side, angle] of [[0, leftAngle], [1, rightAngle]]) {
    const x = side ? 460 : 180;
    const direction = Math.PI / 2 + angle * Math.PI / 180;
    const hipX = x + 80 * Math.cos(direction);
    const hipY = 255 + 80 * Math.sin(direction);
    const set = (index, px, py) => { points[index] = { x: px / 640, y: py / 480, visibility: 1, presence: 1 }; };
    set(25 + side, x, 255); set(27 + side, x, 335);
    set(23 + side, hipX, hipY); set(11 + side, hipX, hipY - 75);
  }
  return points;
}

function render(format, id, analyzer, result, landmarks, extra = {}) {
  return format({ exerciseId: id, exercise: EXERCISES[id], analyzer, result, landmarks,
    width: 640, height: 480, frame: { sourceMode: 'camera', pausedPreview: false }, ...extra });
}

const quiet = () => createDebugTelemetry({ warn() {} });

test('приседания: показано реальное среднее FSM, измерения сторон, таз и наклон', () => {
  const analyzer = new SquatAnalyzer({ videoWidth: 640, videoHeight: 480 });
  const pose = squatPose(175, 125);
  analyzer.repCount = 3;
  const result = analyzer.update(pose);
  assert.deepEqual(Object.keys(result), ['repCount', 'currentPhase', 'currentErrors', 'currentWarnings',
    'isClean', 'measurementReliable', 'feedbackMessage']);
  assert.equal(result.currentPhase, 'STANDING'); // среднее 150° больше порога 145°
  const snapshot = analyzer.getDebugMeasurements();
  assert.ok(Math.abs(snapshot.kneeAngle - 150) < 1e-8);
  const text = render(quiet(), 'squat', analyzer, result, pose);
  assert.match(text, /Exercise: Приседания \(squat\)/);
  assert.match(text, /State \/ Phase: STANDING/);
  assert.match(text, /Raw Reps: 3/);
  assert.match(text, /Knee FSM avg: 150\.0°/);
  assert.match(text, /Knee min rep: 180\.0°/);
  assert.match(text, /Knee FSM L\/R: 175\.0° \/ 125\.0°/);
  assert.match(text, /Hip L\/R \(диаг\.\): \d+\.\d° \/ \d+\.\d°/);
  assert.match(text, /Trunk L\/R \(форма\): 0\.0° \/ 0\.0°/);
  assert.match(text, /hip\s+1\.00\/1\.00 \| 1\.00\/1\.00/);
  assert.match(text, /Feedback:/);
});

test('недостаточная видимость исключает сторону из реального среднего, но сама по себе не вызывает warn', () => {
  const warnings = [];
  const format = createDebugTelemetry({ warn: (message) => warnings.push(message) });
  const analyzer = new SquatAnalyzer({ videoWidth: 640, videoHeight: 480 });
  const pose = squatPose(175, 100);
  pose[26].visibility = 0.1;
  const result = analyzer.update(pose);
  const text = render(format, 'squat', analyzer, result, pose);
  assert.equal(analyzer.currentPhase, 'STANDING');
  assert.match(text, /Knee FSM avg: 175\.0°/);
  assert.match(text, /Knee FSM L\/R: 175\.0° \/ —/);
  assert.match(text, /knee\s+1\.00\/1\.00 \| 0\.10\/1\.00/);
  assert.deepEqual(warnings, []);
});

test('потеря позы очищает углы и видимость, но показывает фактическую сохранённую фазу и счётчик', () => {
  const analyzer = new SquatAnalyzer({ videoWidth: 640, videoHeight: 480 });
  analyzer.update(squatPose());
  analyzer.repCount = 2;
  const result = analyzer.update(null);
  const text = render(quiet(), 'squat', analyzer, result, null);
  assert.match(text, /Frame: поза отсутствует/);
  assert.match(text, /State \/ Phase: WAITING/); // отсутствие человека сразу отменяет попытку
  assert.match(text, /Raw Reps: 2/);
  assert.match(text, /Knee FSM avg: —/);
  assert.match(text, /shoulder\s+—\/— \| —\/—/);
  for (let i = 0; i < 9; i += 1) analyzer.update(null);
  assert.equal(analyzer.currentPhase, 'WAITING');
  assert.equal(analyzer.getDebugMeasurements().kneeAngle, null);
  analyzer.resetTracking();
  assert.equal(analyzer.getDebugMeasurements(), null);
});

test('warn называет отсутствующие и NaN-точки, не повторяется на каждом кадре и снова срабатывает после восстановления', () => {
  let now = 0;
  const warnings = [];
  const format = createDebugTelemetry({ warn: (message) => warnings.push(message), now: () => now, warningIntervalMs: 1000 });
  const analyzer = new SquatAnalyzer({ videoWidth: 640, videoHeight: 480 });
  const invalid = squatPose();
  invalid[25].x = NaN;
  invalid[12] = undefined;
  invalid[24].presence = NaN;
  for (let frame = 0; frame < 20; frame += 1) {
    render(format, 'squat', analyzer, analyzer.update(invalid), invalid);
    now += 20;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /left knee \[25\]: x=NaN/);
  assert.match(warnings[0], /right shoulder \[12\]: точка undefined/);
  assert.match(warnings[0], /right hip \[24\]: presence=NaN/);
  const valid = squatPose();
  render(format, 'squat', analyzer, analyzer.update(valid), valid);
  now = 1500;
  render(format, 'squat', analyzer, analyzer.update(invalid), invalid);
  assert.equal(warnings.length, 2);
});

test('приседания: смешанные 2D/3D и NaN Z отражают реальную недоступность входа FSM', () => {
  const warnings = [];
  const format = createDebugTelemetry({ warn: (message) => warnings.push(message) });
  const analyzer = new SquatAnalyzer({ videoWidth: 640, videoHeight: 480 });
  const pose = squatPose(175, 125);
  pose[23].z = 0;
  pose[24].z = NaN;
  const result = analyzer.update(pose);
  const text = render(format, 'squat', analyzer, result, pose);
  assert.equal(analyzer.getDebugMeasurements().kneeAngle, null);
  assert.match(text, /Knee FSM avg: —/);
  assert.match(warnings.join('\n'), /left knee \[25\]: z=undefined \(смешаны 2D и 3D\)/);
  assert.match(warnings.join('\n'), /right hip \[24\]: z=NaN/);
});

function samplePose() {
  const points = Array.from({ length: 33 }, (_, index) => ({
    x: 0.25 + (index % 2) * 0.4 + (index % 3) * 0.01,
    y: 0.1 + index * 0.023, z: 0, visibility: 0.95, presence: 0.9
  }));
  return points;
}

test('все упражнения показывают реальные состояние/метрику и подписанные углы своего кадра', () => {
  const format = quiet();
  for (const [id, exercise] of Object.entries(EXERCISES)) {
    const analyzer = createAnalyzer(id);
    analyzer.setFrameSize(640, 480);
    const pose = samplePose();
    const result = exercise.input === 'delta' ? analyzer.update(pose, 0)
      : exercise.input === 'timestamp' ? analyzer.update(pose, 100) : analyzer.update(pose);
    const text = render(format, id, analyzer, result, pose, { hold: { delta: 0, increment: 0 } });
    assert.ok(text.includes(`(${id})`), id);
    assert.match(text, /Visibility \/ Presence \(L \| R\):/, id);
    assert.match(text, /Feedback:/, id);
    assert.doesNotMatch(text, /NaN°/, id);
    if (exercise.mode === 'time') {
      assert.match(text, /State \/ Phase: — \(для удержания FSM нет\)/, id);
      assert.match(text, /Raw Reps: — \(таймер\)/, id);
      assert.match(text, /Hold: 0 s/, id);
    } else {
      assert.ok(text.includes(`State / Phase: ${analyzer.currentPhase}`), id);
      assert.ok(text.includes(`Raw Reps: ${analyzer.repCount}`), id);
    }
    if (id !== 'squat') assert.match(text, /Angles 2D \(диаг\., не вход анализатора\)/, id);
  }
});

test('планка: прирост, неверная форма, первый кадр, большой интервал и пауза объясняются отдельно', () => {
  const format = quiet();
  const pose = samplePose();
  const analyzer = { activeHoldTime: 1.234567, maxFrameGapSeconds: 1 };
  const correct = { activeHoldTime: analyzer.activeHoldTime, isFormCorrect: true, feedbackMessage: 'Форма подтверждена.' };
  const call = (result, hold, frame = { pausedPreview: false }) => render(format, 'plank', analyzer, result, pose, { hold, frame });
  let text = call(correct, { delta: 0.1, increment: 0.1, previousFormCorrect: true, maxFrameGapSeconds: 1 });
  assert.match(text, /Hold: 1\.234567 s/);
  assert.match(text, /Hold reason: начислено 0\.1 s/);
  text = call({ ...correct, isFormCorrect: false, feedbackMessage: 'Не видна опора.' }, { delta: 0.1, increment: 0 });
  assert.match(text, /форма или необходимые точки не подтверждены/);
  assert.match(text, /Feedback: Не видна опора/);
  text = call(correct, { delta: 0, increment: 0, previousFormCorrect: false, maxFrameGapSeconds: 1 });
  assert.match(text, /нужен второй корректный кадр; интервал кадра равен нулю/);
  text = call(correct, { delta: 1.5, increment: 0, previousFormCorrect: true, maxFrameGapSeconds: 1 });
  assert.match(text, /слишком большой интервал между кадрами/);
  text = call(correct, { delta: 0, increment: 0 }, { pausedPreview: true });
  assert.match(text, /пауза \/ предпросмотр; время не начисляется/);
  assert.match(text, /Frame: предпросмотр на паузе/);
});

test('боковая планка: изменение опорной стороны и отсутствие Z плеч названы явно', () => {
  const warnings = [];
  const format = createDebugTelemetry({ warn: (message) => warnings.push(message) });
  const pose = samplePose();
  delete pose[11].z;
  pose[12].z = NaN;
  const analyzer = { activeHoldTime: 2 };
  const result = { isFormCorrect: true, feedbackMessage: 'Форма подтверждена.' };
  const hold = { delta: 0.1, increment: 0, previousFormCorrect: true,
    previousSupportSide: 'left', currentSupportSide: 'right', maxFrameGapSeconds: 1 };
  const text = render(format, 'sidePlank', analyzer, result, pose, { hold });
  assert.match(text, /изменилась опорная сторона/);
  assert.match(text, /Body midpoints:/);
  assert.match(text, /Shoulders \/ вертикаль кадра:/);
  assert.match(warnings.join('\n'), /left shoulder \[11\]: z=undefined/);
  assert.match(warnings.join('\n'), /right shoulder \[12\]: z=NaN/);
});

test('предпросмотр отжиманий не выдаёт временную фазу кадра за сохранённое состояние', () => {
  const format = quiet();
  const analyzer = { currentPhase: 'WAITING', repCount: 4, activeSide: null };
  const result = { currentPhase: 'TOP', repCount: 4, feedbackMessage: 'Предпросмотр.' };
  const text = render(format, 'pushup', analyzer, result, samplePose(), { frame: { pausedPreview: true } });
  assert.match(text, /State \/ Phase: WAITING/);
  assert.match(text, /Preview phase: TOP \(не сохранена\)/);
  assert.match(text, /Raw Reps: 4/);
});

test('сброс без кадра не повторяет старые углы или подсказку и не создаёт предупреждений', () => {
  const warnings = [];
  const format = createDebugTelemetry({ warn: (message) => warnings.push(message) });
  const analyzer = new SquatAnalyzer({ videoWidth: 640, videoHeight: 480 });
  const pose = squatPose();
  render(format, 'squat', analyzer, analyzer.update(pose), pose);
  const text = render(format, 'squat', analyzer, null, null, { message: 'Видео на паузе' });
  assert.match(text, /Frame: Видео на паузе/);
  assert.match(text, /Angles: —/);
  assert.match(text, /Visibility: —/);
  assert.doesNotMatch(text, /175\.0°|Feedback:/);
  assert.deepEqual(warnings, []);
});

test('повторная ошибка внутри ограничения не теряется, если остаётся на следующих кадрах', () => {
  let now = 0;
  const warnings = [];
  const format = createDebugTelemetry({ warn: (message) => warnings.push(message), now: () => now, warningIntervalMs: 1000 });
  const analyzer = new SquatAnalyzer({ videoWidth: 640, videoHeight: 480 });
  const valid = squatPose();
  const invalid = squatPose();
  invalid[25].x = NaN;
  render(format, 'squat', analyzer, analyzer.update(invalid), invalid);
  now = 100;
  render(format, 'squat', analyzer, analyzer.update(valid), valid);
  now = 200;
  render(format, 'squat', analyzer, analyzer.update(invalid), invalid);
  assert.equal(warnings.length, 1);
  now = 1000;
  render(format, 'squat', analyzer, analyzer.update(invalid), invalid);
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /left knee \[25\]: x=NaN/);
  now = 5000;
  render(format, 'squat', analyzer, analyzer.update(invalid), invalid);
  assert.equal(warnings.length, 2);
});

test('отжимания: показаны фактический ориентированный угол и явная замена пятки лодыжкой', () => {
  const warnings = [];
  const format = createDebugTelemetry({ warn: (message) => warnings.push(message) });
  const analyzer = createAnalyzer('pushup');
  analyzer.setFrameSize(640, 480);
  const points = Array.from({ length: 33 }, () => ({ x: NaN, y: NaN, visibility: 0 }));
  const set = (index, x, y) => { points[index] = { x, y, visibility: 1, presence: 1 }; };
  set(11, 0.2, 0.4); set(13, 0.2, 0.55); set(15, 0.2, 0.7);
  set(23, 0.5, 0.35); set(27, 0.8, 0.4); set(29, 0.8, 0.4);
  let result = analyzer.update(points, 100);
  let measurement = analyzer.getDebugMeasurements();
  let text = render(format, 'pushup', analyzer, result, points);
  assert.ok(measurement.directedBodyAngle > 180);
  assert.ok(text.includes(`Body FSM / heel (ориентир.): ${measurement.directedBodyAngle.toFixed(1)}°`));
  assert.match(text, /Body \/ heel L\/R:/);
  assert.match(text, /Body \/ ankle \(fallback\) L\/R:/);
  assert.match(text, /Elbow min rep: 180\.0°/);
  points[29] = undefined;
  result = analyzer.update(points, 200);
  measurement = analyzer.getDebugMeasurements();
  text = render(format, 'pushup', analyzer, result, points);
  assert.equal(measurement.bodyReference, 'ankle');
  assert.ok(text.includes(`Body FSM / ankle fallback (ориентир.): ${measurement.directedBodyAngle.toFixed(1)}°`));
  assert.match(warnings.join('\n'), /left heel \[29\]: точка undefined/);
});
