import { findAngle, findVerticalAngle } from './geometry.js';

// Эвристическая оценка по изображению; она не заменяет консультацию специалиста.

export const SQUAT_PHASE = Object.freeze({
  WAITING: 'WAITING',
  STANDING: 'STANDING',
  DESCENDING: 'DESCENDING',
  BOTTOM: 'BOTTOM',
  ASCENDING: 'ASCENDING'
});

export const SQUAT_ERROR = Object.freeze({
  SHALLOW: 'Недостаточная глубина приседания',
  BACK_LEAN: 'Чрезмерный наклон корпуса',
  KNEES_INWARD: 'Колени смещаются внутрь',
  KNEE_PAST_TOE: 'Колено выходит за носок'
});

// Предупреждения не включаются в currentErrors и не делают повтор грязным.
export const SQUAT_WARNING = Object.freeze({
  BACK_LEAN: 'Небольшой наклон корпуса',
  KNEE_PAST_TOE: SQUAT_ERROR.KNEE_PAST_TOE,
  INSUFFICIENT_DATA: 'Недостаточно данных для оценки повтора'
});

const SIDES = [
  { shoulder: 11, hip: 23, knee: 25, ankle: 27, heel: 29, toe: 31 },
  { shoulder: 12, hip: 24, knee: 26, ankle: 28, heel: 30, toe: 32 }
];
const VISIBILITY = 0.5;
const STANDING_ANGLE = 145;
const DESCENDING_ANGLE = 135;
const DEPTH_ANGLE = 100;
const WARN_BACK_LEAN = 50;
const MAX_BACK_LEAN = 52;
const ERROR_CONFIRM_FRAMES = 6;
const ANGLE_EPSILON = 1e-9;
const REVERSAL = 3;
const PLATEAU_FRAMES = 6;
const PLATEAU_RANGE = 1.5;
const MAX_MISSING_FRAMES = 10;
const EPSILON = 1e-6;

function isReliable(point) {
  return point && Number.isFinite(point.x) && Number.isFinite(point.y)
    && (point.z === undefined || Number.isFinite(point.z))
    && (point.visibility === undefined || (Number.isFinite(point.visibility) && point.visibility >= VISIBILITY))
    && (point.presence === undefined || (Number.isFinite(point.presence) && point.presence >= VISIBILITY));
}

function framePoint(point, width, height) {
  if (!isReliable(point)) return null;
  // X и Z масштабируются по ширине кадра, Y — по высоте, как в app.js.
  const result = { x: point.x * width, y: point.y * height };
  if (point.z !== undefined) result.z = point.z * width;
  return result;
}

function measureSide(landmarks, indices, width, height) {
  const shoulder = framePoint(landmarks?.[indices.shoulder], width, height);
  const hip = framePoint(landmarks?.[indices.hip], width, height);
  const knee = framePoint(landmarks?.[indices.knee], width, height);
  const ankle = framePoint(landmarks?.[indices.ankle], width, height);
  return {
    shoulder,
    hip,
    knee,
    ankle,
    heel: framePoint(landmarks?.[indices.heel], width, height),
    toe: framePoint(landmarks?.[indices.toe], width, height),
    kneeAngle: findAngle(hip, knee, ankle),
    backAngle: findVerticalAngle(shoulder, hip)
  };
}

// Ракурс приблизительно оценивается по ширине плеч/таза относительно длины корпуса.
// Промежуточный или плохо видимый ракурс не используется для проверки коленей.
function inferView([left, right]) {
  if (!left.shoulder || !right.shoulder || !left.hip || !right.hip) return 'unknown';
  const shoulderSpan = Math.abs(left.shoulder.x - right.shoulder.x);
  const hipSpan = Math.abs(left.hip.x - right.hip.x);
  const leftTorso = Math.hypot(left.shoulder.x - left.hip.x, left.shoulder.y - left.hip.y);
  const rightTorso = Math.hypot(right.shoulder.x - right.hip.x, right.shoulder.y - right.hip.y);
  const torsoLength = (leftTorso + rightTorso) / 2;
  if (torsoLength <= EPSILON) return 'unknown';

  const ratio = (shoulderSpan + hipSpan) / (2 * torsoLength);
  if (ratio >= 0.7) return 'front';
  if (ratio <= 0.35) return 'side';
  return 'unknown';
}

// Фронтальный вид: сравниваем X коленей с X лодыжек по направлению к центру стойки.
// Знак вычисляется по самой стойке, поэтому порядок сторон и зеркалирование X не меняют результат.
function kneesInwardSides([left, right]) {
  if (!left.ankle || !right.ankle || (!left.knee && !right.knee)) return null;
  const span = right.ankle.x - left.ankle.x;
  const stanceWidth = Math.abs(span);
  const shinLengths = [left, right]
    .filter((side) => side.knee && side.ankle)
    .map((side) => Math.hypot(side.knee.x - side.ankle.x, side.knee.y - side.ankle.y));
  const meanShin = shinLengths.reduce((sum, length) => sum + length, 0) / shinLengths.length;
  if (stanceWidth <= Math.max(EPSILON, meanShin * 0.08)) return null;

  const direction = Math.sign(span);
  const tolerance = stanceWidth * 0.1;
  return [
    Boolean(left.knee && (left.knee.x - left.ankle.x) * direction > tolerance),
    Boolean(right.knee && (right.ankle.x - right.knee.x) * direction > tolerance)
  ];
}

// Боковой вид: направление «вперёд» определяем по пятке и носку, а не по знаку X.
function kneePastToeSides(sides) {
  let checked = false;
  const flags = sides.map((side) => {
    if (!side.knee || !side.heel || !side.toe) return false;
    const footX = side.toe.x - side.heel.x;
    const footLength = Math.hypot(footX, side.toe.y - side.heel.y);
    // Почти вертикальная проекция стопы не позволяет надёжно определить её направление.
    if (footLength <= EPSILON || Math.abs(footX) < footLength * 0.35) return false;
    checked = true;
    return (side.knee.x - side.toe.x) * Math.sign(footX) > footLength * 0.05;
  });
  return checked ? flags : null;
}

// Подсветка отражает только текущий подтверждённый кадр, а не сохранённую
// ошибку, уже исправленную спортсменом. Недосед отмечается лишь на финише.
function getHighlightedSegments(sides, kneeFlags, leanErrors, leanWarnings, shallow) {
  const segments = [];
  sides.forEach((side, index) => {
    const points = SIDES[index];
    if (kneeFlags?.[index]) {
      segments.push({ start: points.knee, end: points.ankle, level: 'warning' });
    }
    if (shallow && side.kneeAngle !== null) {
      segments.push({ start: points.hip, end: points.knee, level: 'warning' });
      segments.push({ start: points.knee, end: points.ankle, level: 'warning' });
    }
    if (leanErrors[index] || leanWarnings[index]) {
      segments.push({ start: points.shoulder, end: points.hip,
        level: leanErrors[index] ? 'danger' : 'warning' });
    }
  });
  return segments;
}

export class SquatAnalyzer {
  constructor({ view = 'auto', videoWidth = 1, videoHeight = 1 } = {}) {
    this.repCount = 0;
    this.summaryAttemptSequence = 0;
    this.summaryAttempt = null;
    this.frameWidth = 1;
    this.frameHeight = 1;
    this.setView(view);
    this.resetTracking();
    this.setFrameSize(videoWidth, videoHeight);
  }

  setView(view) {
    if (!['auto', 'front', 'side'].includes(view)) {
      throw new TypeError('Ракурс должен быть auto, front или side.');
    }
    this.view = view;
  }

  setFrameSize(width, height) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new TypeError('Размеры видеокадра должны быть положительными числами.');
    }
    const previousRatio = this.frameWidth / this.frameHeight;
    if (Math.abs(previousRatio - width / height) > EPSILON) this.resetTracking();
    this.frameWidth = width;
    this.frameHeight = height;
  }

  // Используется при остановке/смене камеры: незавершённый повтор отменяется,
  // но уже засчитанные повторения сохраняются.
  resetTracking() {
    this.currentPhase = SQUAT_PHASE.WAITING;
    this.minimumKneeAngle = 180;
    this.localMinimum = null;
    this.localMaximum = null;
    this.recentAngles = [];
    this.reachedBottom = false;
    this.missingFrames = 0;
    this.leanFrames = [0, 0];
    this.attemptErrors = new Set();
    this.attemptWarnings = new Set();
    this.attemptMissing = false;
    this.attemptKneeSides = null;
    this.completedMessage = '';
    this.highlightedSegments = [];
    this.debugMeasurements = null;
  }

  // Сегменты текущего кадра для визуализации, без изменения формата update().
  getHighlightedSegments() {
    return this.highlightedSegments;
  }

  // Последние измерения именно этого автомата; не участвуют в подсчёте.
  getDebugMeasurements() {
    return this.debugMeasurements;
  }

  reset() {
    this.repCount = 0;
    this.summaryAttemptSequence = 0;
    this.summaryAttempt = null;
    this.resetTracking();
  }

  startDescent(angle, newRep) {
    this.currentPhase = SQUAT_PHASE.DESCENDING;
    this.localMinimum = angle;
    this.localMaximum = null;
    this.minimumKneeAngle = newRep ? angle : Math.min(this.minimumKneeAngle, angle);
    this.recentAngles = [angle];
    if (newRep) this.reachedBottom = false;
    this.completedMessage = '';
    // Первый кадр спуска может сразу достичь ориентира глубины.
    if (angle <= DEPTH_ANGLE + ANGLE_EPSILON) {
      this.reachedBottom = true;
      this.currentPhase = SQUAT_PHASE.BOTTOM;
    }
  }

  finishAttempt() {
    // Глубину окончательно определяем только после возврата в стойку,
    // по экстремуму за всё движение, а не по углу последнего кадра.
    const minimumAngle = this.minimumKneeAngle;
    const shallow = minimumAngle > DEPTH_ANGLE + ANGLE_EPSILON;
    if (shallow) this.attemptErrors.add(SQUAT_ERROR.SHALLOW);
    this.repCount += 1; // Недосед тоже является повтором, но получает замечание.
    const errors = Object.freeze([...this.attemptErrors]);
    const warnings = Object.freeze([...this.attemptWarnings]);
    const snapshot = Object.freeze({
      sequence: ++this.summaryAttemptSequence,
      counted: true,
      minimumAngle,
      errors,
      warnings,
      isClean: errors.length ? false : this.attemptMissing ? null : true
    });
    this.summaryAttempt = snapshot;
    this.currentPhase = SQUAT_PHASE.STANDING;
    this.completedMessage = shallow
      ? 'Повтор засчитан. Недосед: угол колена в нижней точке больше 100°.'
      : 'Повтор засчитан. Можно начинать следующий.';
    this.minimumKneeAngle = 180;
    this.localMinimum = null;
    this.localMaximum = null;
    this.recentAngles = [];
    this.reachedBottom = false;
    this.leanFrames = [0, 0];
    this.attemptErrors = new Set();
    this.attemptWarnings = new Set();
    this.attemptMissing = false;
    this.attemptKneeSides = null;
    return snapshot;
  }

  advancePhase(angle) {
    if ([SQUAT_PHASE.DESCENDING, SQUAT_PHASE.BOTTOM, SQUAT_PHASE.ASCENDING].includes(this.currentPhase)) {
      this.minimumKneeAngle = Math.min(this.minimumKneeAngle, angle);
    }
    let completed = null;
    switch (this.currentPhase) {
      case SQUAT_PHASE.WAITING:
        // Без наблюдавшейся исходной стойки подъём не станет повтором.
        if (angle > STANDING_ANGLE) this.currentPhase = SQUAT_PHASE.STANDING;
        break;

      case SQUAT_PHASE.STANDING:
        if (angle < DESCENDING_ANGLE) this.startDescent(angle, true);
        break;

      case SQUAT_PHASE.DESCENDING: {
        this.localMinimum = Math.min(this.localMinimum, angle);
        this.recentAngles.push(angle);
        if (this.recentAngles.length > PLATEAU_FRAMES) this.recentAngles.shift();
        const plateau = this.recentAngles.length === PLATEAU_FRAMES
          && Math.max(...this.recentAngles) - Math.min(...this.recentAngles) <= PLATEAU_RANGE;
        if (angle <= DEPTH_ANGLE + ANGLE_EPSILON) {
          this.reachedBottom = true;
          this.currentPhase = SQUAT_PHASE.BOTTOM;
        } else if (angle > STANDING_ANGLE) {
          // Даже неглубокая попытка засчитывается с замечанием на финише.
          completed = this.finishAttempt();
        } else if (angle >= this.localMinimum + REVERSAL || plateau) {
          // Разворот или плато до достижения глубины дают подсказку, но не BOTTOM.
          this.currentPhase = SQUAT_PHASE.ASCENDING;
          this.localMaximum = angle;
        }
        break;
      }

      case SQUAT_PHASE.BOTTOM:
        this.localMinimum = Math.min(this.localMinimum, angle);
        if (angle > STANDING_ANGLE) {
          // При пропуске кадров можно перейти из низа сразу в стойку.
          completed = this.finishAttempt();
        } else if (angle >= this.localMinimum + REVERSAL) {
          this.currentPhase = SQUAT_PHASE.ASCENDING;
          this.localMaximum = angle;
        }
        break;

      case SQUAT_PHASE.ASCENDING:
        if (!this.reachedBottom && angle <= DEPTH_ANGLE + ANGLE_EPSILON) {
          // Даже после неглубокого плато порог глубины подтверждается сразу.
          this.startDescent(angle, false);
        } else if (angle > STANDING_ANGLE) {
          completed = this.finishAttempt();
        } else {
          this.localMaximum = Math.max(this.localMaximum, angle);
          if (angle < DESCENDING_ANGLE && angle <= this.localMaximum - REVERSAL) {
            // Можно продолжить спуск до возврата наверх; ранее достигнутый низ сохраняется.
            this.startDescent(angle, false);
          }
        }
        break;
    }
    return completed;
  }

  update(landmarks) {
    const sides = SIDES.map((side) => measureSide(landmarks, side, this.frameWidth, this.frameHeight));
    const active = [SQUAT_PHASE.DESCENDING, SQUAT_PHASE.BOTTOM, SQUAT_PHASE.ASCENDING].includes(this.currentPhase);
    const kneeSides = sides.map((side) => side.kneeAngle !== null);
    // Состав сторон фиксируем на первом кадре спуска. Новая сторона не
    // подменяет потерянную, а частичное среднее не создаёт ложную глубину.
    const trackedSides = active && this.attemptKneeSides ? this.attemptKneeSides : kneeSides;
    const trackedAngles = sides.filter((_side, index) => trackedSides[index]).map((side) => side.kneeAngle);
    const kneeAngle = trackedAngles.length && trackedAngles.every((angle) => angle !== null)
      ? trackedAngles.reduce((sum, angle) => sum + angle, 0) / trackedAngles.length : null;
    const measurementReliable = kneeAngle !== null
      && sides.every((side, index) => !trackedSides[index] || side.backAngle !== null);
    // kneeAngle — точное значение, передаваемое в автомат. Угол таза — диагностика.
    const debugMeasurements = {
      kneeAngle,
      sides: sides.map((side) => ({
        kneeAngle: side.kneeAngle,
        hipAngle: findAngle(side.shoulder, side.hip, side.knee),
        trunkAngle: side.backAngle
      }))
    };
    if (kneeAngle === null) {
      // Недостоверный кадр прерывает последовательность даже при сохранении FSM.
      this.leanFrames = [0, 0];
      if (active) {
        this.attemptMissing = true;
        this.attemptWarnings.add(SQUAT_WARNING.INSUFFICIENT_DATA);
      }
      this.highlightedSegments = [];
      this.missingFrames += 1;
      if (!Array.isArray(landmarks) || !landmarks.length || this.missingFrames >= MAX_MISSING_FRAMES) {
        this.resetTracking();
      }
      this.debugMeasurements = debugMeasurements;
      return {
        repCount: this.repCount,
        currentPhase: this.currentPhase,
        currentErrors: [],
        currentWarnings: active ? [SQUAT_WARNING.INSUFFICIENT_DATA] : [],
        isClean: null,
        measurementReliable: false,
        feedbackMessage: 'Покажите камере таз, колени и лодыжки.'
      };
    }

    this.missingFrames = 0;
    this.debugMeasurements = debugMeasurements;
    const starting = this.currentPhase === SQUAT_PHASE.STANDING && kneeAngle < DESCENDING_ANGLE;
    if (starting) {
      // Ошибки и их последовательности не перетекают из предыдущего повтора.
      this.leanFrames = [0, 0];
      this.attemptErrors = new Set();
      this.attemptWarnings = new Set();
      this.attemptMissing = false;
      this.attemptKneeSides = [...kneeSides];
    }
    const errors = [];
    const warnings = [];
    const leanErrors = [false, false];
    const leanWarnings = [false, false];
    sides.forEach((side, index) => {
      const angle = side.backAngle;
      this.leanFrames[index] = measurementReliable && trackedSides[index] && side.kneeAngle !== null && angle !== null
        && angle > MAX_BACK_LEAN + ANGLE_EPSILON ? this.leanFrames[index] + 1 : 0;
      if (this.leanFrames[index] >= ERROR_CONFIRM_FRAMES) {
        leanErrors[index] = true;
      } else if (measurementReliable && trackedSides[index] && side.kneeAngle !== null && angle !== null && angle > WARN_BACK_LEAN + ANGLE_EPSILON
          && angle <= MAX_BACK_LEAN + ANGLE_EPSILON) {
        leanWarnings[index] = true;
      }
    });
    if (leanErrors.some(Boolean)) errors.push(SQUAT_ERROR.BACK_LEAN);
    if (leanWarnings.some(Boolean)) warnings.push(SQUAT_WARNING.BACK_LEAN);

    const view = this.view === 'auto' ? inferView(sides) : this.view;
    let kneeFlags = null;
    if (kneeAngle < 150 && (this.currentPhase !== SQUAT_PHASE.WAITING || kneeAngle > STANDING_ANGLE)) {
      if (view === 'front') {
        kneeFlags = kneesInwardSides(sides);
        if (kneeFlags?.some(Boolean)) errors.push(SQUAT_ERROR.KNEES_INWARD);
      } else if (view === 'side') {
        kneeFlags = kneePastToeSides(sides);
        if (kneeFlags?.some(Boolean)) warnings.push(SQUAT_WARNING.KNEE_PAST_TOE);
      }
    }

    if (active || starting) {
      if (!measurementReliable) {
        this.attemptMissing = true;
        warnings.push(SQUAT_WARNING.INSUFFICIENT_DATA);
      }
      errors.forEach((error) => this.attemptErrors.add(error));
      warnings.forEach((warning) => this.attemptWarnings.add(warning));
    }
    const completed = this.advancePhase(kneeAngle);
    const currentErrors = [...new Set([...errors, ...(completed?.errors ?? [])])];
    const currentWarnings = [...new Set([...warnings, ...(completed?.warnings ?? [])])];
    this.highlightedSegments = getHighlightedSegments(sides, kneeFlags, leanErrors, leanWarnings,
      Boolean(completed?.errors.includes(SQUAT_ERROR.SHALLOW)));

    let feedbackMessage;
    if (currentErrors.includes(SQUAT_ERROR.BACK_LEAN)) {
      feedbackMessage = 'Проверьте наклон корпуса: ориентир — не более 52° к вертикали кадра.';
    } else if (currentErrors.includes(SQUAT_ERROR.KNEES_INWARD)) {
      feedbackMessage = 'Не сводите колени внутрь: направляйте их к стопам.';
    } else if (currentErrors.includes(SQUAT_ERROR.SHALLOW)) {
      feedbackMessage = this.completedMessage;
    } else if (currentWarnings.includes(SQUAT_WARNING.INSUFFICIENT_DATA)) {
      feedbackMessage = 'Чистота повтора не подтверждена: проверьте видимость плеч, таза и ног.';
    } else if (currentWarnings.includes(SQUAT_WARNING.BACK_LEAN)) {
      feedbackMessage = 'Наклон корпуса близок к ориентиру: сохраняйте устойчивое положение.';
    } else if (currentWarnings.includes(SQUAT_WARNING.KNEE_PAST_TOE)) {
      feedbackMessage = 'Колено оказалось впереди носка: проверьте положение и ракурс.';
    } else if (this.currentPhase === SQUAT_PHASE.WAITING) {
      feedbackMessage = 'Встаньте прямо, чтобы начать отсчёт.';
    } else if (kneeAngle < 150 && view === 'unknown') {
      feedbackMessage = 'Ракурс не определён: выберите вид спереди или сбоку.';
    } else if (kneeAngle < 150 && kneeFlags === null) {
      feedbackMessage = view === 'front'
        ? 'Для проверки коленей покажите камере колени и лодыжки.'
        : 'Для проверки коленей покажите камере стопы и пятки.';
    } else if (this.currentPhase === SQUAT_PHASE.STANDING) {
      feedbackMessage = this.completedMessage || 'Встаньте прямо и начните приседание.';
    } else if (this.currentPhase === SQUAT_PHASE.DESCENDING) {
      feedbackMessage = 'Опускайтесь подконтрольно.';
    } else if (this.currentPhase === SQUAT_PHASE.BOTTOM) {
      feedbackMessage = 'Достигнута целевая глубина. Поднимайтесь.';
    } else {
      feedbackMessage = 'Выпрямляйтесь до исходного положения.';
    }
    if (completed && !feedbackMessage.includes('Повтор засчитан')) {
      feedbackMessage += ` ${this.completedMessage}`;
    }

    return { repCount: this.repCount, currentPhase: this.currentPhase, currentErrors, currentWarnings,
      isClean: completed?.isClean ?? null, measurementReliable, feedbackMessage };
  }
}
