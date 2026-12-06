/**
 * Полукруглый контрол выбора числа в стиле Apple Sleep Dial.
 *
 * Глубокий желоб, выпуклая ребристая дуга с круглой ручкой-бегунком и внутренний
 * полуциферблат с рисками. Палец захватывается самой дугой (touch-action: none +
 * setPointerCapture + data-swipe="off"), поэтому при прокрутке экран не уезжает
 * ни вбок, ни вверх-вниз. Резкий свайп (flick) докручивает по инерции.
 *
 * Тап по числу в центре без перетаскивания открывает ручной ввод с клавиатуры.
 */
import { haptic } from './tg.js';
import { escape } from './ui.js';

function fmt(v) {
  return Number(Number(v).toFixed(2)).toString();
}

function polar(cx, cy, r, deg) {
  const rad = ((deg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function arcPath(cx, cy, r, startDeg, endDeg) {
  const p1 = polar(cx, cy, r, startDeg);
  const p2 = polar(cx, cy, r, endDeg);
  const large = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
  return `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
}

/**
 * Рисует SVG полукруга для текущего значения.
 * Окно шкалы динамическое (14 шагов): дуга всегда остаётся точной, но можно
 * прокручивать до любого веса (0..300) без ограничения в один оборот.
 */
export function dialSVG({
  value, step, min = 0, max = 300, unit = '', sub = '', subClass = '', compact = false,
}) {
  const safeStep = step > 0 ? step : 1;
  const W = 304;
  const H = compact ? 104 : 138;
  const cx = W / 2;
  const cy = compact ? 128 : 160;
  const rTrack = compact ? 104 : 128;
  const rInner = compact ? 84 : 104;
  const trackW = compact ? 26 : 32;
  const arcW = compact ? 20 : 24;
  const knobR = compact ? 10 : 12;

  const startDeg = -72;
  const endDegMax = 72;
  const span = endDegMax - startDeg;

  const windowSteps = 14;
  const rawMin = Math.floor((value / safeStep - 7) / 2) * 2 * safeStep;
  const winMin = Math.max(min, Math.min(max - windowSteps * safeStep, rawMin));
  const winMax = Math.min(max, winMin + windowSteps * safeStep);
  const frac = Math.max(0.06, Math.min(1, (value - winMin) / Math.max(safeStep, winMax - winMin)));
  const curDeg = startDeg + frac * span;

  // Риски внутреннего полуциферблата. Подписи ставим только на трёх опорных
  // точках (лево / верх / право), чтобы не задевать крупное трёхзначное число.
  let ticks = '';
  const totalTicks = 28;
  for (let i = 0; i <= totalTicks; i += 1) {
    const d = startDeg + (span * i) / totalTicks;
    const isMajor = i % 4 === 0;
    const p1 = polar(cx, cy, rInner - 3, d);
    const p2 = polar(cx, cy, rInner - (isMajor ? 10 : 6), d);
    ticks += `<line x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}"
      stroke="${isMajor ? 'var(--on-surface-variant)' : 'var(--outline)'}"
      stroke-width="${isMajor ? 1.4 : 1}" opacity="${isMajor ? 0.85 : 0.4}"/>`;
    if (!compact && (i === 4 || i === 14 || i === 24)) {
      const lp = polar(cx, cy, rInner - 19, d);
      const lv = winMin + (i / totalTicks) * (winMax - winMin);
      ticks += `<text x="${lp.x.toFixed(1)}" y="${(lp.y + 3).toFixed(1)}" text-anchor="middle"
        font-size="10" font-weight="600" fill="var(--on-surface-variant)" class="num">${fmt(lv)}</text>`;
    }
  }

  // Поперечные рёбра (ribbed grip) на выпуклой дуге.
  let ribs = '';
  const ribCount = Math.max(2, Math.round((curDeg - startDeg) / 6.5));
  for (let i = 1; i < ribCount; i += 1) {
    const d = startDeg + ((curDeg - startDeg) * i) / ribCount;
    const p1 = polar(cx, cy, rTrack - (compact ? 5 : 6.5), d);
    const p2 = polar(cx, cy, rTrack + (compact ? 5 : 6.5), d);
    ribs += `<line x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}"
      stroke="var(--dial-arc-rib)" stroke-width="1.6" stroke-linecap="round"/>`;
  }

  const pStart = polar(cx, cy, rTrack, startDeg);
  const pKnob = polar(cx, cy, rTrack, curDeg);

  return `
    <svg class="dial-svg" viewBox="0 0 ${W} ${H}" width="100%" aria-hidden="true">
      <path d="${arcPath(cx, cy, rTrack, startDeg, endDegMax)}"
            fill="none" stroke="var(--dial-groove)" stroke-width="${trackW}" stroke-linecap="round"/>
      <path d="${arcPath(cx, cy, rInner, startDeg - 12, endDegMax + 12)} L ${cx} ${H + 20} Z"
            fill="var(--dial-inner)"/>
      ${ticks}
      <path d="${arcPath(cx, cy, rTrack, startDeg, curDeg)}"
            fill="none" stroke="var(--dial-arc)" stroke-width="${arcW}" stroke-linecap="round"/>
      ${ribs}
      <circle cx="${pStart.x.toFixed(1)}" cy="${pStart.y.toFixed(1)}" r="${compact ? 3 : 3.5}"
              fill="var(--primary)" opacity="0.7"/>
      <circle cx="${pKnob.x.toFixed(1)}" cy="${pKnob.y.toFixed(1)}" r="${knobR}"
              fill="var(--dial-knob)" stroke="var(--primary)" stroke-width="2"/>
      <circle cx="${pKnob.x.toFixed(1)}" cy="${pKnob.y.toFixed(1)}" r="${compact ? 2.5 : 3.2}"
              fill="var(--dial-knob-icon)"/>
      <text x="${cx}" y="${compact ? 84 : 112}" text-anchor="middle"
            font-size="${compact ? 28 : 36}" font-weight="700" letter-spacing="-0.02em"
            fill="var(--on-surface)" class="num dial-val">${fmt(value)}${unit
              ? `<tspan font-size="${compact ? 13 : 16}" font-weight="500" fill="var(--on-surface-variant)"> ${escape(unit)}</tspan>`
              : ''}</text>
      ${sub ? `<text x="${cx}" y="${compact ? 99 : 130}" text-anchor="middle"
        font-size="11" font-weight="500" class="dial-sub ${subClass}">${escape(sub)}</text>` : ''}
    </svg>
  `;
}

/**
 * Вешает управление на контейнер .dial-stage (перетаскивание + инерция + тап по числу).
 */
export function wireDial(stage, {
  get, set, getStep, min = 0, max = 300, pxPerStep = 14, onUpdate, onTapNumber,
}) {
  if (!stage) return;

  let dragging = false;
  let moved = false;
  let startX = 0;
  let startVal = 0;
  let lastX = 0;
  let lastAt = 0;
  let vel = 0;
  let raf = 0;

  const snap = (raw) => {
    const step = getStep() || 1;
    const snapped = Math.round(raw / step) * step;
    return Math.max(min, Math.min(max, Math.round(snapped * 100) / 100));
  };

  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button, input')) return;
    cancelAnimationFrame(raf);
    dragging = true;
    moved = false;
    startX = lastX = e.clientX;
    startVal = get();
    lastAt = performance.now();
    vel = 0;
    stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 6) moved = true;
    const step = getStep() || 1;
    const next = snap(startVal + (dx / pxPerStep) * step);
    if (next !== get()) {
      set(next);
      haptic('light');
      onUpdate();
    }
    const now = performance.now();
    if (now > lastAt) {
      vel = (e.clientX - lastX) / (now - lastAt);
      lastX = e.clientX;
      lastAt = now;
    }
  });

  const end = (e) => {
    if (!dragging) return;
    dragging = false;

    // Короткий тап по числу в центре без перетаскивания → ручной ввод.
    if (!moved && onTapNumber) {
      const rect = stage.getBoundingClientRect();
      const relY = (e.clientY - rect.top) / rect.height;
      const relX = (e.clientX - rect.left) / rect.width;
      if (relY > 0.42 && relX > 0.25 && relX < 0.75) {
        onTapNumber();
        return;
      }
    }

    if (performance.now() - lastAt > 80 || Math.abs(vel) < 0.14) return;
    let v = vel * 16;
    let cur = get();
    const tick = () => {
      v *= 0.90;
      if (Math.abs(v) < 0.3) return;
      const step = getStep() || 1;
      cur += (v / pxPerStep) * step;
      const next = snap(cur);
      if (next !== get()) {
        set(next);
        haptic('light');
        onUpdate();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  };

  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
}
