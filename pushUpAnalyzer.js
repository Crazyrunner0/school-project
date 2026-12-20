import { findAngle } from './geometry.js';

// Оценка боковой 2D-проекции не измеряет изгиб позвоночника, контакт с полом
// или риск травмы. Пороговые углы — программные ориентиры, не диагноз.
export const PUSHUP_PHASE = Object.freeze({
  WAITING: 'WAITING',
  TOP: 'TOP',
  DESCENDING: 'DESCENDING',
  BOTTOM: 'BOTTOM',
  ASCENDING: 'ASCENDING'
});

export const PUSHUP_ERROR = Object.freeze({
  SHALLOW: 'Отжимайтесь глубже',
  HIP_SAG: 'Не прогибайте таз (поясницу)',
  HIP_HIGH: 'Опустите таз ниже',
  SHORT_TOP: 'Выпрямляйте руки вверху',
  BODY_ALIGNMENT: 'Проверьте линию тела'
});

const SIDES = Object.freeze({
  left: { shoulder: 11, elbow: 13, wrist: 15, hip: 23, ankle: 27 },
  right: { shoulder: 12, elbow: 14, wrist: 16, hip: 24, ankle: 28 }
});
const MIN_VISIBILITY = 0.5;
const TOP_ANGLE = 145;
const DESCENDING_ANGLE = 135;
const BOTTOM_ANGLE = 100;
const STRAIGHT_ANGLE = 160;
const SAG_ANGLE = 150;
const HIGH_HIP_ANGLE = 195;
const SHORT_TOP_ANGLE = TOP_ANGLE;
const REVERSAL = 3;
const PLATEAU_RANGE = 2;
const PLATEAU_MS = 600;
const COOLDOWN_MS = 800;
const MIN_HORIZONTAL_RATIO = 0.5;
const MIN_SEGMENT_RATIO = 0.01;
const MIN_BODY_SPAN_RATIO = 0.08;
const MAX_PROFILE_SPAN_RATIO = 0.6;
const EPSILON = 1e-6;
const LIMITATION = 'Оценка приблизительна: изгиб позвоночника и контакт с полом не определяются.';

// X и Y нормированы по разным размерам видео. Используем пиксели кадра и
// только 2D: относительная глубина Z MediaPipe не является точным 3D-измерением.
function framePoint(point, width, height) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)
      || point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return null;
  // Без visibility нельзя надёжно выбрать сторону по её среднему значению.
  if (!Number.isFinite(point.visibility) || point.visibility < MIN_VISIBILITY || point.visibility > 1) return null;
  if (point.presence !== undefined && (!Number.isFinite(point.presence)
      || point.presence < MIN_VISIBILITY || point.presence > 1)) return null;
  return { x: point.x * width, y: point.y * height, visibility: point.visibility };
}

function measureSide(landmarks, side, width, height) {
  const indices = SIDES[side];
  const get = (key) => framePoint(landmarks?.[indices[key]], width, height);
  const shoulder = get('shoulder');
  const elbow = get('elbow');
  const wrist = get('wrist');
  const hip = get('hip');
  const ankle = get('ankle');
  const points = [shoulder, elbow, wrist, hip, ankle];
  if (points.some((point) => !point)) return null;

  const elbowAngle = findAngle(shoulder, elbow, wrist);
  const bodyAngle = findAngle(shoulder, hip, ankle);
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const torsoLength = distance(shoulder, hip);
  const dx = ankle.x - shoulder.x;
  const dy = ankle.y - shoulder.y;
  const span = Math.hypot(dx, dy);
  const shortSide = Math.min(width, height);
  // Совпадающие или очень маленькие сегменты и почти вертикальная поза
  // дают неустойчивые углы и не подтверждают боковой вид отжиманий.
  if (elbowAngle === null || bodyAngle === null || span < shortSide * MIN_BODY_SPAN_RATIO
      || [torsoLength, distance(hip, ankle), distance(shoulder, elbow), distance(elbow, wrist)]
        .some((length) => length < shortSide * MIN_SEGMENT_RATIO)
      || Math.abs(dx) < span * MIN_HORIZONTAL_RATIO) return null;
  // Таз должен находиться между плечом и лодыжкой хотя бы приблизительно.
  const projection = ((hip.x - shoulder.x) * dx + (hip.y - shoulder.y) * dy) / (span * span);
  if (projection < -0.2 || projection > 1.2) return null;

  // findAngle даёт 0–180°. Если таз выше линии плечо–лодыжка, используем
  // 360° минус этот угол. Нормировка по знаку X сохраняет смысл при зеркале.
  // Ось Y считается направленной вниз: для интерпретации нужна ровная камера.
  const cross = dx * (hip.y - shoulder.y) - dy * (hip.x - shoulder.x);
  const directedBodyAngle = cross * Math.sign(dx) < 0 ? 360 - bodyAngle : bodyAngle;
  const meanVisibility = points.reduce((sum, point) => sum + point.visibility, 0) / points.length;
  return { side, indices, elbowAngle, bodyAngle, directedBodyAngle, meanVisibility, torsoLength };
}

// Явно фронтальный ракурс приблизительно отбраковываем, если видны обе
// стороны. При перекрытии другой стороны строго боковой вид не доказан.
function looksNonSide(landmarks, pose, width, height) {
  const distances = [];
  for (const key of ['shoulder', 'hip']) {
    const left = framePoint(landmarks?.[SIDES.left[key]], width, height);
    const right = framePoint(landmarks?.[SIDES.right[key]], width, height);
    if (left && right) distances.push(Math.hypot(left.x - right.x, left.y - right.y));
  }
  return distances.length > 0
    && distances.reduce((sum, distance) => sum + distance, 0) / distances.length
      > pose.torsoLength * MAX_PROFILE_SPAN_RATIO + EPSILON;
}

function postureErrors(pose) {
  if (pose.directedBodyAngle < SAG_ANGLE - EPSILON) return [PUSHUP_ERROR.HIP_SAG];
  if (pose.directedBodyAngle > HIGH_HIP_ANGLE + EPSILON) return [PUSHUP_ERROR.HIP_HIGH];
  if (pose.bodyAngle < STRAIGHT_ANGLE - EPSILON) return [PUSHUP_ERROR.BODY_ALIGNMENT];
  return [];
}

function errorMessage(errors) {
  if (errors.includes(PUSHUP_ERROR.HIP_SAG)) return `${PUSHUP_ERROR.HIP_SAG}. Поднимите таз ближе к линии плечо–лодыжка.`;
  if (errors.includes(PUSHUP_ERROR.HIP_HIGH)) return `${PUSHUP_ERROR.HIP_HIGH}. Сохраняйте комфортную линию тела.`;
  if (errors.includes(PUSHUP_ERROR.BODY_ALIGNMENT)) return `${PUSHUP_ERROR.BODY_ALIGNMENT}: плечо, таз и лодыжка должны оставаться ближе к одной линии.`;
  if (errors.includes(PUSHUP_ERROR.SHORT_TOP)) return `${PUSHUP_ERROR.SHORT_TOP}.`;
  if (errors.includes(PUSHUP_ERROR.SHALLOW)) return `${PUSHUP_ERROR.SHALLOW} в комфортной амплитуде.`;
  return '';
}

export class PushUpAnalyzer {
  constructor({ videoWidth = 1, videoHeight = 1, maxFrameGapMs = 1000 } = {}) {
    if (!Number.isFinite(maxFrameGapMs) || maxFrameGapMs <= 0) {
      throw new TypeError('maxFrameGapMs должен быть положительным числом миллисекунд.');
    }
    this.frameWidth = 1;
    this.frameHeight = 1;
    this.maxFrameGapMs = maxFrameGapMs;
    this.repCount = 0;
    this.lastRepTimestampMs = null;
    this.lastTimestampMs = null;
    this.summaryAttemptSequence = 0;
    this.summaryAttempt = null;
    this.resetTracking();
    this.setFrameSize(videoWidth, videoHeight);
  }

  // На каждом источнике передавайте реальные размеры: X и Y имеют разный масштаб.
  setFrameSize(width, height) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new TypeError('Размеры видеокадра должны быть положительными числами.');
    }
    if (this.frameWidth !== width || this.frameHeight !== height) this.resetTracking();
    this.frameWidth = width;
    this.frameHeight = height;
  }

  // Перемотка, пауза, смена источника или потеря позы отменяют лишь текущую
  // попытку. Счётчик и время последнего зачёта сохраняются вместе с кулдауном.
  resetTracking() {
    this.currentPhase = PUSHUP_PHASE.WAITING;
    this.activeSide = null;
    this.sideLocked = false;
    this.attempt = null;
    this.highlightedPoints = [];
  }

  reset() {
    this.repCount = 0;
    this.lastRepTimestampMs = null;
    this.lastTimestampMs = null;
    this.summaryAttemptSequence = 0;
    this.summaryAttempt = null;
    this.resetTracking();
  }

  // Подсветка показывает лишь отрезок плечо–таз, не реальную форму позвоночника.
  getHighlightedSegments() {
    if (this.highlightedPoints.length !== 2) return [];
    return [{ start: this.highlightedPoints[0], end: this.highlightedPoints[1], level: 'danger' }];
  }

  finishAttempt(counted, errors) {
    const snapshot = Object.freeze({
      sequence: ++this.summaryAttemptSequence,
      counted,
      errors: Object.freeze([...new Set(errors)])
    });
    this.summaryAttempt = snapshot;
    this.attempt = null;
    this.sideLocked = false;
    return snapshot;
  }

  // Необязательный timestampMs — строго возрастающие миллисекунды одного
  // монотонного источника, в том числе после resetTracking(). Смена временной
  // шкалы возможна только после reset(); иначе кулдаун нельзя проверить.
  // При вызове update(landmarks) используется performance.now().
  update(landmarks, timestampMs) {
    const explicitTimestamp = timestampMs !== undefined;
    if (!explicitTimestamp) {
      timestampMs = performance.now();
      if (this.lastTimestampMs !== null) timestampMs = Math.max(timestampMs, this.lastTimestampMs + 0.001);
    }
    if (!Number.isFinite(timestampMs) || timestampMs < 0
        || (this.lastTimestampMs !== null && timestampMs <= this.lastTimestampMs)) {
      this.resetTracking();
      throw new RangeError('Время кадра должно быть неотрицательным и строго возрастающим.');
    }
    if (this.lastTimestampMs !== null && timestampMs - this.lastTimestampMs > this.maxFrameGapMs) {
      this.resetTracking();
    }
    this.lastTimestampMs = timestampMs;

    const candidates = Object.keys(SIDES)
      .map((side) => measureSide(landmarks, side, this.frameWidth, this.frameHeight))
      .filter(Boolean)
      .sort((a, b) => b.meanVisibility - a.meanVisibility);
    let pose;
    // Сторона фиксируется уже при исходном TOP: небольшие колебания
    // visibility между кадрами не должны стирать начало движения.
    if (this.activeSide && (this.sideLocked || this.attempt)) {
      pose = candidates.find((candidate) => candidate.side === this.activeSide);
    } else {
      pose = candidates[0];
      // Между попытками выбираем большую среднюю visibility; координаты
      // разных сторон никогда не смешиваются в одном повторе.
      if (pose && this.activeSide && pose.side !== this.activeSide) this.resetTracking();
    }
    if (!pose) {
      this.resetTracking();
      return {
        repCount: this.repCount,
        currentPhase: this.currentPhase,
        currentErrors: [],
        feedbackMessage: `Покажите сбоку плечо, локоть, кисть, таз и лодыжку одной стороны. ${LIMITATION}`,
        statusColor: 'yellow',
        highlightedPoints: []
      };
    }
    if (looksNonSide(landmarks, pose, this.frameWidth, this.frameHeight)) {
      this.resetTracking();
      return {
        repCount: this.repCount,
        currentPhase: this.currentPhase,
        currentErrors: [],
        feedbackMessage: `Поверните камеру сбоку и покажите тело целиком. ${LIMITATION}`,
        statusColor: 'yellow',
        highlightedPoints: []
      };
    }
    this.activeSide = pose.side;
    if (this.currentPhase === PUSHUP_PHASE.TOP) this.sideLocked = true;
    const frameErrors = postureErrors(pose);
    this.highlightedPoints = frameErrors.includes(PUSHUP_ERROR.HIP_SAG)
      ? [pose.indices.shoulder, pose.indices.hip] : [];
    if (this.attempt) frameErrors.forEach((error) => this.attempt.errors.add(error));

    const angle = pose.elbowAngle;
    let completed = null;
    let cooldownBlocked = false;
    let shortTopPlateau = false;
    if (this.currentPhase === PUSHUP_PHASE.WAITING) {
      if (angle > TOP_ANGLE) {
        this.currentPhase = PUSHUP_PHASE.TOP;
        this.sideLocked = true;
      }
    } else if (this.currentPhase === PUSHUP_PHASE.TOP) {
      // Между 135° и 145° оставляем гистерезис, чтобы дрожание не начинало попытку.
      if (angle < DESCENDING_ANGLE) {
        this.attempt = { minAngle: angle, maxAscent: null, plateauAngle: null, plateauSince: null,
          reachedBottom: angle < BOTTOM_ANGLE, errors: new Set(frameErrors) };
        this.currentPhase = this.attempt.reachedBottom ? PUSHUP_PHASE.BOTTOM : PUSHUP_PHASE.DESCENDING;
      }
    } else if (this.currentPhase === PUSHUP_PHASE.DESCENDING) {
      this.attempt.minAngle = Math.min(this.attempt.minAngle, angle);
      if (angle < BOTTOM_ANGLE) {
        this.attempt.reachedBottom = true;
        this.attempt.errors.delete(PUSHUP_ERROR.SHALLOW);
        this.currentPhase = PUSHUP_PHASE.BOTTOM;
      } else if (angle >= this.attempt.minAngle + REVERSAL - EPSILON) {
        this.attempt.errors.add(PUSHUP_ERROR.SHALLOW);
        this.attempt.maxAscent = angle;
        this.currentPhase = PUSHUP_PHASE.ASCENDING;
      }
    } else if (this.currentPhase === PUSHUP_PHASE.BOTTOM) {
      this.attempt.minAngle = Math.min(this.attempt.minAngle, angle);
      if (angle >= this.attempt.minAngle + REVERSAL - EPSILON) {
        this.attempt.maxAscent = angle;
        this.currentPhase = PUSHUP_PHASE.ASCENDING;
      }
    } else if (this.currentPhase === PUSHUP_PHASE.ASCENDING) {
      this.attempt.maxAscent = Math.max(this.attempt.maxAscent, angle);
    }

    if (this.currentPhase === PUSHUP_PHASE.ASCENDING) {
      // Плато и разворот приблизительно подтверждают незавершённый подъём.
      // Временная остановка не становится итоговой ошибкой, если подъём продолжен.
      if (this.attempt.plateauAngle === null || Math.abs(angle - this.attempt.plateauAngle) > PLATEAU_RANGE) {
        this.attempt.plateauAngle = angle;
        this.attempt.plateauSince = timestampMs;
      }
      shortTopPlateau = angle <= SHORT_TOP_ANGLE
        && timestampMs - this.attempt.plateauSince >= PLATEAU_MS;
      if (angle > TOP_ANGLE) {
        cooldownBlocked = this.attempt.reachedBottom && this.lastRepTimestampMs !== null
          && timestampMs - this.lastRepTimestampMs < COOLDOWN_MS;
        const counted = this.attempt.reachedBottom && !cooldownBlocked;
        if (counted) {
          this.repCount += 1;
          this.lastRepTimestampMs = timestampMs;
        }
        completed = this.finishAttempt(counted, this.attempt.errors);
        this.currentPhase = PUSHUP_PHASE.TOP;
      } else if (this.attempt.maxAscent - angle >= REVERSAL - EPSILON) {
        if (!this.attempt.reachedBottom && angle < DESCENDING_ANGLE) {
          // Неглубокий разворот можно исправить, продолжив тот же спуск.
          this.attempt.minAngle = Math.min(this.attempt.minAngle, angle);
          this.attempt.maxAscent = null;
          this.attempt.plateauAngle = null;
          this.attempt.plateauSince = null;
          this.attempt.errors.delete(PUSHUP_ERROR.SHALLOW);
          shortTopPlateau = false;
          if (angle < BOTTOM_ANGLE) {
            this.attempt.reachedBottom = true;
            this.currentPhase = PUSHUP_PHASE.BOTTOM;
          } else {
            this.currentPhase = PUSHUP_PHASE.DESCENDING;
          }
        } else {
          // После достигнутого низа новый спуск без верха завершает попытку.
          if (this.attempt.maxAscent <= SHORT_TOP_ANGLE) this.attempt.errors.add(PUSHUP_ERROR.SHORT_TOP);
          completed = this.finishAttempt(false, this.attempt.errors);
          this.currentPhase = PUSHUP_PHASE.WAITING;
        }
      }
    }

    // Ошибки положения показываем по текущему кадру, но в итог попытки
    // передаём все замечания, которые были замечены во время движения.
    const liveAttemptErrors = this.attempt?.errors.has(PUSHUP_ERROR.SHALLOW) ? [PUSHUP_ERROR.SHALLOW] : [];
    if (shortTopPlateau && !completed) liveAttemptErrors.push(PUSHUP_ERROR.SHORT_TOP);
    const errors = [...new Set([...frameErrors, ...(completed?.errors ?? liveAttemptErrors)])];
    let message = errorMessage(frameErrors) || errorMessage(errors);
    if (completed) {
      const outcome = completed.counted ? 'Повтор засчитан.' : cooldownBlocked
        ? 'Повтор не засчитан: между зачётами нужно не менее 0,8 секунды.'
        : 'Повтор не засчитан. Вернитесь в исходное положение.';
      message = [message, outcome].filter(Boolean).join(' ');
    }
    if (!message) {
      const notes = {
        WAITING: 'Начните с выпрямленных рук: угол локтя больше 145°.',
        TOP: 'Исходное положение определено. Опускайтесь подконтрольно.',
        DESCENDING: 'Опускайтесь подконтрольно.',
        BOTTOM: 'Нижняя точка достигнута. Поднимайтесь подконтрольно.',
        ASCENDING: 'Плавно выпрямляйте руки.'
      };
      message = notes[this.currentPhase];
    }
    const statusColor = this.highlightedPoints.length ? 'red'
      : errors.length || cooldownBlocked || this.currentPhase === PUSHUP_PHASE.WAITING ? 'yellow' : 'green';
    return {
      repCount: this.repCount,
      currentPhase: this.currentPhase,
      currentErrors: errors,
      feedbackMessage: `${message} ${LIMITATION}`,
      statusColor,
      highlightedPoints: [...this.highlightedPoints]
    };
  }
}
