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

// Временные подсказки и неполные данные не являются ошибками повтора.
export const PUSHUP_WARNING = Object.freeze({
  SHORT_TOP: PUSHUP_ERROR.SHORT_TOP,
  HEEL_NOT_VISIBLE: 'Пятка не видна; ориентир по лодыжке'
});

const SIDES = Object.freeze({
  left: { shoulder: 11, elbow: 13, wrist: 15, hip: 23, ankle: 27, heel: 29 },
  right: { shoulder: 12, elbow: 14, wrist: 16, hip: 24, ankle: 28, heel: 30 }
});
const MIN_VISIBILITY = 0.5;
const TOP_ANGLE = 145;
const DESCENDING_ANGLE = 135;
const BOTTOM_ANGLE = 100;
const SAG_ANGLE = 145;
const HIGH_HIP_ANGLE = 195;
const ERROR_CONFIRM_FRAMES = 6;
const ANGLE_EPSILON = 1e-9;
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
  const heel = get('heel');
  const ankle = get('ankle');
  // Пятка — основной ориентир. Лодыжка позволяет продолжить подсчёт при
  // перекрытии стопы, но не подтверждает чистоту положения корпуса.
  const bodyReference = heel ? 'heel' : 'ankle';
  const foot = heel || ankle;
  const points = [shoulder, elbow, wrist, hip, foot];
  if (points.some((point) => !point)) return null;

  const elbowAngle = findAngle(shoulder, elbow, wrist);
  const bodyAngle = findAngle(shoulder, hip, foot);
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const torsoLength = distance(shoulder, hip);
  const dx = foot.x - shoulder.x;
  const dy = foot.y - shoulder.y;
  const span = Math.hypot(dx, dy);
  const shortSide = Math.min(width, height);
  // Совпадающие или очень маленькие сегменты и почти вертикальная поза
  // дают неустойчивые углы и не подтверждают боковой вид отжиманий.
  if (elbowAngle === null || bodyAngle === null || span < shortSide * MIN_BODY_SPAN_RATIO
      || [torsoLength, distance(hip, foot), distance(shoulder, elbow), distance(elbow, wrist)]
        .some((length) => length < shortSide * MIN_SEGMENT_RATIO)
      || Math.abs(dx) < span * MIN_HORIZONTAL_RATIO) return null;
  const projection = ((hip.x - shoulder.x) * dx + (hip.y - shoulder.y) * dy) / (span * span);
  if (projection < -0.2 || projection > 1.2) return null;

  // findAngle даёт 0–180°. Если таз выше линии плечо–пятка, используем
  // 360° минус этот угол. Нормировка по знаку X сохраняет смысл при зеркале.
  const cross = dx * (hip.y - shoulder.y) - dy * (hip.x - shoulder.x);
  const directedBodyAngle = cross * Math.sign(dx) < 0 ? 360 - bodyAngle : bodyAngle;
  const meanVisibility = points.reduce((sum, point) => sum + point.visibility, 0) / points.length;
  return { side, indices, elbowAngle, directedBodyAngle, bodyReference, meanVisibility, torsoLength };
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

function postureError(pose) {
  if (pose.directedBodyAngle < SAG_ANGLE - ANGLE_EPSILON) return PUSHUP_ERROR.HIP_SAG;
  if (pose.directedBodyAngle > HIGH_HIP_ANGLE + ANGLE_EPSILON) return PUSHUP_ERROR.HIP_HIGH;
  return null;
}

function errorMessage(errors) {
  if (errors.includes(PUSHUP_ERROR.HIP_SAG)) return `${PUSHUP_ERROR.HIP_SAG}. Поднимите таз ближе к линии плечо–пятка.`;
  if (errors.includes(PUSHUP_ERROR.HIP_HIGH)) return `${PUSHUP_ERROR.HIP_HIGH}. Сохраняйте комфортную линию тела.`;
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
    this.minimumElbowAngle = 180;
    this.postureError = null;
    this.postureFrames = 0;
    this.lastBodyReference = null;
    this.highlightedPoints = [];
    this.debugMeasurements = null;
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

  getDebugMeasurements() {
    return this.debugMeasurements;
  }

  finishAttempt(counted) {
    const errors = Object.freeze([...this.attempt.errors]);
    const warnings = Object.freeze([...this.attempt.warnings].filter((warning) => !this.attempt.errors.has(warning)));
    const snapshot = Object.freeze({
      sequence: ++this.summaryAttemptSequence,
      counted,
      minimumAngle: this.attempt.minAngle,
      errors,
      warnings,
      isClean: !counted ? null : errors.length ? false : this.attempt.missing ? null : true
    });
    this.summaryAttempt = snapshot;
    this.attempt = null;
    this.minimumElbowAngle = 180;
    this.postureError = null;
    this.postureFrames = 0;
    this.lastBodyReference = null;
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
        currentWarnings: [],
        isClean: null,
        measurementReliable: false,
        feedbackMessage: `Покажите сбоку плечо, локоть, кисть, таз и пятку одной стороны. ${LIMITATION}`,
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
        currentWarnings: [],
        isClean: null,
        measurementReliable: false,
        feedbackMessage: `Поверните камеру сбоку и покажите тело целиком. ${LIMITATION}`,
        statusColor: 'yellow',
        highlightedPoints: []
      };
    }
    this.activeSide = pose.side;
    if (this.currentPhase === PUSHUP_PHASE.TOP) this.sideLocked = true;
    const angle = pose.elbowAngle;
    const starting = this.currentPhase === PUSHUP_PHASE.TOP && angle < DESCENDING_ANGLE;
    if (starting || this.lastBodyReference !== pose.bodyReference) {
      // Нельзя склеивать кадры до повтора или разные ориентиры стопы.
      this.postureError = null;
      this.postureFrames = 0;
    }
    this.lastBodyReference = pose.bodyReference;
    this.debugMeasurements = { elbowAngle: angle, directedBodyAngle: pose.directedBodyAngle,
      bodyReference: pose.bodyReference, side: pose.side };
    const currentPosture = pose.bodyReference === 'heel' ? postureError(pose) : null;
    if (currentPosture && currentPosture === this.postureError) this.postureFrames += 1;
    else {
      this.postureError = currentPosture;
      this.postureFrames = currentPosture ? 1 : 0;
    }
    const frameErrors = this.postureFrames >= ERROR_CONFIRM_FRAMES ? [currentPosture] : [];
    const frameWarnings = pose.bodyReference === 'ankle' ? [PUSHUP_WARNING.HEEL_NOT_VISIBLE] : [];
    this.highlightedPoints = frameErrors.length ? [pose.indices.shoulder, pose.indices.hip] : [];
    if (this.attempt) {
      frameErrors.forEach((error) => this.attempt.errors.add(error));
      frameWarnings.forEach((warning) => this.attempt.warnings.add(warning));
      if (pose.bodyReference !== 'heel') this.attempt.missing = true;
    }

    let completed = null;
    let cooldownBlocked = false;
    let shortTopPlateau = false;
    if (this.currentPhase === PUSHUP_PHASE.WAITING) {
      if (angle > TOP_ANGLE) {
        this.currentPhase = PUSHUP_PHASE.TOP;
        this.sideLocked = true;
      }
    } else if (this.currentPhase === PUSHUP_PHASE.TOP) {
      if (starting) {
        this.minimumElbowAngle = angle;
        this.attempt = { minAngle: angle, maxAscent: null, plateauAngle: null, plateauSince: null,
          reachedBottom: angle <= BOTTOM_ANGLE + ANGLE_EPSILON,
          errors: new Set(frameErrors), warnings: new Set(frameWarnings), missing: pose.bodyReference !== 'heel' };
        this.currentPhase = this.attempt.reachedBottom ? PUSHUP_PHASE.BOTTOM : PUSHUP_PHASE.DESCENDING;
      }
    } else {
      // Экстремум обновляется и при спуске, и внизу, и во время подъёма.
      this.attempt.minAngle = Math.min(this.attempt.minAngle, angle);
      this.minimumElbowAngle = this.attempt.minAngle;
      const hadBottom = this.attempt.reachedBottom;
      if (angle <= BOTTOM_ANGLE + ANGLE_EPSILON) this.attempt.reachedBottom = true;
      if (this.currentPhase === PUSHUP_PHASE.DESCENDING) {
        if (this.attempt.reachedBottom) {
          this.currentPhase = PUSHUP_PHASE.BOTTOM;
        } else if (angle >= this.attempt.minAngle + REVERSAL - EPSILON) {
          this.attempt.maxAscent = angle;
          this.currentPhase = PUSHUP_PHASE.ASCENDING;
        }
      } else if (this.currentPhase === PUSHUP_PHASE.BOTTOM) {
        if (angle >= this.attempt.minAngle + REVERSAL - EPSILON) {
          this.attempt.maxAscent = angle;
          this.currentPhase = PUSHUP_PHASE.ASCENDING;
        }
      } else if (this.currentPhase === PUSHUP_PHASE.ASCENDING) {
        if (!hadBottom && this.attempt.reachedBottom) {
          // Углубление возможно и после прежнего неглубокого разворота.
          this.currentPhase = PUSHUP_PHASE.BOTTOM;
          this.attempt.maxAscent = null;
          this.attempt.plateauAngle = null;
          this.attempt.plateauSince = null;
        } else {
          this.attempt.maxAscent = Math.max(this.attempt.maxAscent, angle);
        }
      }
    }

    if (this.currentPhase === PUSHUP_PHASE.ASCENDING) {
      if (this.attempt.plateauAngle === null || Math.abs(angle - this.attempt.plateauAngle) > PLATEAU_RANGE) {
        this.attempt.plateauAngle = angle;
        this.attempt.plateauSince = timestampMs;
      }
      shortTopPlateau = angle <= SHORT_TOP_ANGLE
        && timestampMs - this.attempt.plateauSince >= PLATEAU_MS;
      if (shortTopPlateau) this.attempt.warnings.add(PUSHUP_WARNING.SHORT_TOP);
      if (angle > TOP_ANGLE) {
        // Окончательно определяем глубину только по минимуму при возврате наверх.
        const shallow = this.attempt.minAngle > BOTTOM_ANGLE + ANGLE_EPSILON;
        if (shallow) this.attempt.errors.add(PUSHUP_ERROR.SHALLOW);
        cooldownBlocked = !shallow && this.lastRepTimestampMs !== null
          && timestampMs - this.lastRepTimestampMs < COOLDOWN_MS;
        const counted = !shallow && !cooldownBlocked;
        if (counted) {
          this.repCount += 1;
          this.lastRepTimestampMs = timestampMs;
        }
        completed = this.finishAttempt(counted);
        this.currentPhase = PUSHUP_PHASE.TOP;
      } else if (this.attempt.maxAscent - angle >= REVERSAL - EPSILON) {
        if (!this.attempt.reachedBottom && angle < DESCENDING_ANGLE) {
          this.attempt.maxAscent = null;
          this.attempt.plateauAngle = null;
          this.attempt.plateauSince = null;
          shortTopPlateau = false;
          this.currentPhase = PUSHUP_PHASE.DESCENDING;
        } else {
          // Новый спуск после достигнутого низа без полного верха завершает попытку.
          if (this.attempt.maxAscent <= SHORT_TOP_ANGLE) this.attempt.errors.add(PUSHUP_ERROR.SHORT_TOP);
          completed = this.finishAttempt(false);
          this.currentPhase = PUSHUP_PHASE.WAITING;
        }
      }
    }

    const currentErrors = [...new Set([...frameErrors, ...(completed?.errors ?? [])])];
    const currentWarnings = [...new Set([...frameWarnings,
      ...(shortTopPlateau && !completed ? [PUSHUP_WARNING.SHORT_TOP] : []), ...(completed?.warnings ?? [])])]
      .filter((warning) => !currentErrors.includes(warning));
    let message = errorMessage(currentErrors);
    if (!message && currentWarnings.includes(PUSHUP_WARNING.HEEL_NOT_VISIBLE)) {
      message = 'Пятка не видна: положение тела ориентировочно измеряется по лодыжке, чистота не подтверждена.';
    } else if (!message && currentWarnings.includes(PUSHUP_WARNING.SHORT_TOP)) {
      message = `${PUSHUP_WARNING.SHORT_TOP}.`;
    }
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
    const statusColor = currentErrors.length ? 'red'
      : currentWarnings.length || cooldownBlocked || this.currentPhase === PUSHUP_PHASE.WAITING ? 'yellow' : 'green';
    return {
      repCount: this.repCount,
      currentPhase: this.currentPhase,
      currentErrors,
      currentWarnings,
      isClean: completed?.isClean ?? null,
      measurementReliable: pose.bodyReference === 'heel',
      feedbackMessage: `${message} ${LIMITATION}`,
      statusColor,
      highlightedPoints: [...this.highlightedPoints]
    };
  }
}
