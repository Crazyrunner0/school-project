import { findAngle, findVerticalAngle } from './geometry.js';

// Индексы анатомических сторон MediaPipe, независимо от зеркалирования preview.
const SIDES = {
  left: { shoulder: 11, elbow: 13, wrist: 15, hip: 23, knee: 25, ankle: 27, heel: 29, toe: 31, eye: 2, mouth: 9 },
  right: { shoulder: 12, elbow: 14, wrist: 16, hip: 24, knee: 26, ankle: 28, heel: 30, toe: 32, eye: 5, mouth: 10 }
};

// Только диагностические 2D-проекции. Выбор стороны, 3D, ориентированные
// углы и другие условия в анализаторах могут давать иные входы для FSM.
const PLANS = {
  squat: { joints: ['shoulder', 'hip', 'knee', 'ankle'], angles: [
    { label: 'Knee', parts: ['hip', 'knee', 'ankle'] },
    { label: 'Hip', parts: ['shoulder', 'hip', 'knee'] },
    { label: 'Trunk', parts: ['shoulder', 'hip'], vertical: true }
  ] },
  plank: { joints: ['shoulder', 'elbow', 'wrist', 'hip', 'knee', 'ankle', 'heel', 'toe'], angles: [
    { label: 'Body', parts: ['shoulder', 'hip', 'knee'] },
    { label: 'Knee', parts: ['hip', 'knee', 'ankle'] }
  ] },
  sidePlank: { joints: ['shoulder', 'elbow', 'wrist', 'hip', 'ankle', 'heel', 'toe'], angles: [
    { label: 'Body', parts: ['shoulder', 'hip', 'ankle'] }
  ], midpoints: true },
  bicepCurl: { joints: ['shoulder', 'elbow', 'wrist', 'hip'], angles: [
    { label: 'Elbow', parts: ['shoulder', 'elbow', 'wrist'] },
    { label: 'Shoulder', parts: ['hip', 'shoulder', 'elbow'] }
  ] },
  lunge: { joints: ['shoulder', 'hip', 'knee', 'ankle', 'toe'], angles: [
    { label: 'Knee', parts: ['hip', 'knee', 'ankle'] },
    { label: 'Trunk', parts: ['shoulder', 'hip'], vertical: true }
  ] },
  overheadPress: { joints: ['shoulder', 'elbow', 'wrist', 'hip'], angles: [
    { label: 'Elbow', parts: ['shoulder', 'elbow', 'wrist'] },
    { label: 'Trunk', parts: ['shoulder', 'hip'], vertical: true }
  ] },
  deadlift: { joints: ['shoulder', 'hip', 'knee', 'ankle'], angles: [
    { label: 'Knee', parts: ['hip', 'knee', 'ankle'] },
    { label: 'Trunk', parts: ['shoulder', 'hip'], vertical: true }
  ] },
  jumpingJacks: { joints: ['eye', 'shoulder', 'elbow', 'wrist', 'hip', 'ankle'], angles: [
    { label: 'Arm', parts: ['hip', 'shoulder', 'wrist'] },
    { label: 'Upper arm', parts: ['hip', 'shoulder', 'elbow'] }
  ] },
  gluteBridge: { joints: ['shoulder', 'hip', 'knee', 'ankle'], angles: [
    { label: 'Hip', parts: ['shoulder', 'hip', 'knee'] },
    { label: 'Knee', parts: ['hip', 'knee', 'ankle'] }
  ] },
  pullup: { joints: ['mouth', 'shoulder', 'elbow', 'wrist'], angles: [
    { label: 'Elbow', parts: ['shoulder', 'elbow', 'wrist'] }
  ] },
  pushup: { joints: ['shoulder', 'elbow', 'wrist', 'hip', 'ankle', 'heel'], angles: [
    { label: 'Elbow', parts: ['shoulder', 'elbow', 'wrist'] },
    { label: 'Body / heel', parts: ['shoulder', 'hip', 'heel'] },
    { label: 'Body / ankle (fallback)', parts: ['shoulder', 'hip', 'ankle'] }
  ] }
};
const DEPTH_AWARE = new Set(['squat', 'bicepCurl', 'lunge', 'overheadPress', 'sidePlank']);
const MIN_CONFIDENCE = 0.5;

function planarPoint(landmarks, side, part, width, height) {
  const point = landmarks?.[SIDES[side][part]];
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)
      || point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return null;
  for (const value of [point.visibility, point.presence]) {
    if (value !== undefined && (!Number.isFinite(value) || value < MIN_CONFIDENCE)) return null;
  }
  return { x: point.x * width, y: point.y * height };
}

function angle2D(landmarks, side, spec, width, height) {
  const points = spec.parts.map((part) => planarPoint(landmarks, side, part, width, height));
  return spec.vertical ? findVerticalAngle(...points) : findAngle(...points);
}

function midpoint(a, b) {
  return a && b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : null;
}

function angleText(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)}°` : '—';
}

function secondsText(value) {
  // Микросекунды видны даже при небольшом приросте; исходное значение не меняем.
  return Number.isFinite(value) ? `${Number(value.toFixed(6))} s` : '—';
}

function confidenceText(value) {
  if (value === undefined) return '—';
  return Number.isFinite(value) ? value.toFixed(2) : String(value);
}

function visibilityLines(landmarks, joints) {
  return ['Visibility / Presence (L | R):', ...joints.map((part) => {
    const values = ['left', 'right'].map((side) => {
      const point = landmarks?.[SIDES[side][part]];
      return `${confidenceText(point?.visibility)}/${confidenceText(point?.presence)}`;
    });
    return `  ${part.padEnd(8)} ${values[0]} | ${values[1]}`;
  })];
}

function holdReason(result, frame, hold) {
  if (frame?.pausedPreview) return 'пауза / предпросмотр; время не начисляется';
  if (!result.isFormCorrect) return 'форма или необходимые точки не подтверждены';
  const reasons = [];
  if (hold?.previousFormCorrect === false) reasons.push('нужен второй корректный кадр');
  if (hold?.previousFormCorrect && hold.previousSupportSide != null
      && hold.currentSupportSide != null && hold.previousSupportSide !== hold.currentSupportSide) {
    reasons.push('изменилась опорная сторона');
  }
  if (Number.isFinite(hold?.delta) && hold.delta > hold.maxFrameGapSeconds) {
    reasons.push('слишком большой интервал между кадрами');
  }
  if (hold?.delta === 0) reasons.push('интервал кадра равен нулю');
  if (Number.isFinite(hold?.increment) && hold.increment > 0) return `начислено ${secondsText(hold.increment)}`;
  return reasons.length ? reasons.join('; ') : 'нет прироста за этот кадр';
}

// Повторные одинаковые ошибки не печатаем на каждом кадре. Возврат ошибки
// после восстановления тоже ограничиваем по времени, чтобы не засорять консоль.
function createLandmarkWarner(warn, now, warningIntervalMs) {
  let active = new Set();
  let pending = new Set();
  const lastReported = new Map();
  return (exerciseId, landmarks, plan) => {
    const problems = new Map();
    const add = (side, part, issue) => {
      const index = SIDES[side][part];
      const key = `${exerciseId}:${index}:${issue}`;
      problems.set(key, `${side} ${part} [${index}]: ${issue}`);
    };
    const parts = [...new Set(plan.angles.flatMap((spec) => spec.parts))];
    for (const side of ['left', 'right']) for (const part of parts) {
      const point = landmarks?.[SIDES[side][part]];
      if (point == null) {
        add(side, part, `точка ${point === null ? 'null' : 'undefined'}`);
        continue;
      }
      for (const axis of ['x', 'y']) {
        if (!Number.isFinite(point[axis])) add(side, part, `${axis}=${String(point[axis])}`);
      }
      for (const confidence of ['visibility', 'presence']) {
        if (point[confidence] !== undefined && !Number.isFinite(point[confidence])) {
          add(side, part, `${confidence}=${String(point[confidence])}`);
        }
      }
      // Отсутствующая Z допустима для 2D, кроме глубины плеч в боковой планке.
      if (DEPTH_AWARE.has(exerciseId) && point.z !== undefined && !Number.isFinite(point.z)) {
        add(side, part, `z=${String(point.z)}`);
      } else if (exerciseId === 'sidePlank' && part === 'shoulder' && point.z === undefined) {
        add(side, part, 'z=undefined (нужна глубина плеча)');
      }
    }
    if (exerciseId === 'squat') {
      // findAngle приседаний не смешивает 2D и 3D внутри одного измерения.
      for (const side of ['left', 'right']) for (const spec of plan.angles) {
        const points = spec.parts.map((part) => landmarks?.[SIDES[side][part]]);
        const reliable = points.every((point) => point && Number.isFinite(point.x) && Number.isFinite(point.y)
          && (point.z === undefined || Number.isFinite(point.z))
          && [point.visibility, point.presence].every((v) => v === undefined || (Number.isFinite(v) && v >= MIN_CONFIDENCE)));
        if (reliable && points.some((point) => point.z !== undefined) && points.some((point) => point.z === undefined)) {
          points.forEach((point, index) => {
            if (point.z === undefined) add(side, spec.parts[index], 'z=undefined (смешаны 2D и 3D)');
          });
        }
      }
    }
    const time = now();
    const newlyReported = [];
    for (const [key, message] of problems) {
      if (!active.has(key)) pending.add(key);
      const last = lastReported.get(key);
      if (pending.has(key) && (last === undefined || time < last || time - last >= warningIntervalMs)) {
        newlyReported.push(message);
        lastReported.set(key, time);
        pending.delete(key);
      }
    }
    active = new Set(problems.keys());
    pending = new Set([...pending].filter((key) => active.has(key)));
    if (newlyReported.length) warn(`[Debug Overlay] Некорректные точки: ${newlyReported.join('; ')}`);
  };
}

/** Создаёт изолированный форматтер; он не меняет анализатор или landmarks. */
export function createDebugTelemetry({ warn = (...args) => console.warn(...args), now = () => Date.now(),
  warningIntervalMs = 2000 } = {}) {
  const warnLandmarks = createLandmarkWarner(warn, now, warningIntervalMs);
  return ({ exerciseId, exercise, analyzer, result = null, landmarks = null, frame = null,
    hold = null, width = 1, height = 1, message = 'Ожидание кадра' }) => {
    const plan = PLANS[exerciseId];
    const isHold = exercise.mode === 'time';
    const phase = isHold ? '— (для удержания FSM нет)' : analyzer.currentPhase ?? '—';
    const lines = [
      `Exercise: ${exercise.label} (${exerciseId})`,
      `State / Phase: ${phase}`,
      `Raw Reps: ${isHold ? '— (таймер)' : Number.isFinite(analyzer.repCount) ? analyzer.repCount : '—'}`
    ];
    if (!isHold && analyzer.activeSide !== undefined) {
      lines.push(`Active side: ${analyzer.activeSide ?? '—'}`);
    }
    if (result && frame?.pausedPreview && !isHold && result.currentPhase !== analyzer.currentPhase) {
      lines.push(`Preview phase: ${result.currentPhase ?? '—'} (не сохранена)`);
    }
    if (isHold) {
      lines.push(`Hold: ${secondsText(analyzer.activeHoldTime)}`);
      if (result) {
        lines.push(`Form: ${result.isFormCorrect ? 'подтверждена' : 'не подтверждена'}; Δ: ${secondsText(hold?.delta)}`);
        lines.push(`Hold reason: ${holdReason(result, frame, hold)}`);
      } else {
        lines.push(`Hold reason: ${message}`);
      }
    }
    lines.push(`Frame: ${result ? frame?.pausedPreview ? 'предпросмотр на паузе' : landmarks ? 'поза получена' : 'поза отсутствует' : message}`);
    if (!result || !plan) {
      lines.push('Angles: —', 'Visibility: —');
      return lines.join('\n');
    }
    warnLandmarks(exerciseId, landmarks, plan);
    if (exerciseId === 'squat') {
      const measurements = analyzer.getDebugMeasurements?.();
      const [left, right] = measurements?.sides ?? [];
      lines.push(`Knee FSM avg: ${angleText(measurements?.kneeAngle)}`);
      lines.push(`Knee min rep: ${angleText(analyzer.minimumKneeAngle)}`);
      lines.push(`Knee FSM L/R: ${angleText(left?.kneeAngle)} / ${angleText(right?.kneeAngle)}`);
      lines.push(`Hip L/R (диаг.): ${angleText(left?.hipAngle)} / ${angleText(right?.hipAngle)}`);
      lines.push(`Trunk L/R (форма): ${angleText(left?.trunkAngle)} / ${angleText(right?.trunkAngle)}`);
    } else {
      if (exerciseId === 'pushup') {
        const measurements = analyzer.getDebugMeasurements?.();
        const reference = measurements?.bodyReference === 'heel' ? 'heel'
          : measurements?.bodyReference === 'ankle' ? 'ankle fallback' : '—';
        lines.push(`Body FSM / ${reference} (ориентир.): ${angleText(measurements?.directedBodyAngle)}`);
        lines.push(`Elbow min rep: ${angleText(analyzer.minimumElbowAngle)}`);
      }
      lines.push('Angles 2D (диаг., не вход анализатора):');
      if (plan.midpoints) {
        const get = (part) => midpoint(planarPoint(landmarks, 'left', part, width, height),
          planarPoint(landmarks, 'right', part, width, height));
        const shoulders = ['left', 'right'].map((side) => planarPoint(landmarks, side, 'shoulder', width, height));
        lines.push(`  Body midpoints: ${angleText(findAngle(get('shoulder'), get('hip'), get('ankle')))}`);
        lines.push(`  Shoulders / вертикаль кадра: ${angleText(findVerticalAngle(...shoulders))}`);
      } else {
        for (const spec of plan.angles) {
          const values = ['left', 'right'].map((side) => angleText(angle2D(landmarks, side, spec, width, height)));
          lines.push(`  ${spec.label} L/R: ${values.join(' / ')}`);
        }
      }
    }
    lines.push(...visibilityLines(landmarks, plan.joints));
    if (result.feedbackMessage) lines.push(`Feedback: ${result.feedbackMessage}`);
    return lines.join('\n');
  };
}
