/**
 * 3D-барабан выбора числа в стиле будильника iPadOS / iOS (UIDatePickerStyle.wheels).
 *
 * Вертикальный цилиндр с нативным инерционным скроллом, магнитным snap по строкам,
 * 3D-перспективой (rotateX + плавное затухание к краям, 7 видимых строк) и хаптикой
 * на каждом щелчке.
 *
 * Тап по строке выше/ниже центра плавно прокручивает к ней; тап по уже выбранной
 * строке в центре открывает ручной ввод с клавиатуры.
 *
 * overscroll-behavior: contain + data-swipe="off" не дают странице уезжать при
 * прокрутке барабана.
 */
import { haptic } from './tg.js';
import { escape } from './ui.js';

export function fmtNum(v) {
  return Number(Number(v).toFixed(2)).toString();
}

/**
 * Генерирует список значений от min до max с шагом step.
 * Если текущее значение не попадает на сетку (например, введено вручную 61.5 при
 * шаге 2.5), аккуратно вставляет его на своё место, чтобы барабан не «прыгал».
 */
export function buildValues(min, max, step, current) {
  const safeStep = step > 0 ? step : 1;
  const values = [];
  for (let i = 0; ; i += 1) {
    const v = Math.round((min + i * safeStep) * 100) / 100;
    if (v > max + 1e-6) break;
    values.push(v);
  }
  const cleanCur = Math.round(Number(current) * 100) / 100;
  if (Number.isFinite(cleanCur) && !values.some((v) => Math.abs(v - cleanCur) < 1e-6)) {
    values.push(cleanCur);
    values.sort((a, b) => a - b);
  }
  return values;
}

/**
 * Разметка одной колонки барабана.
 */
export function wheelColumnHTML({ id, values, unit = '', align = 'center', label = '' }) {
  return `
    <div class="wheel-col align-${align}" id="${id}" data-swipe="off" role="listbox" tabindex="0" aria-label="${escape(label)}">
      <div class="wheel-pad" aria-hidden="true"></div>
      ${values.map((v, i) => `
        <div class="wheel-item" role="option" data-idx="${i}">
          <span>${fmtNum(v)}</span>${unit ? `<span class="wheel-unit">${escape(unit)}</span>` : ''}
        </div>
      `).join('')}
      <div class="wheel-pad" aria-hidden="true"></div>
    </div>
  `;
}

/**
 * Оживляет колонку барабана: выставляет начальную позицию, красит 3D-перспективу
 * цилиндра, ловит щелчки с хаптикой, поддерживает мышь на десктопе и тап по строкам.
 */
export function mountWheel(colEl, {
  values, initialValue, itemHeight = 34, onChange, onTapCenter,
}) {
  if (!colEl || !values.length) return;

  const nodes = [...colEl.querySelectorAll('.wheel-item')];
  let currentIdx = Math.max(0, values.findIndex((v) => Math.abs(v - initialValue) < 1e-6));
  colEl.scrollTop = currentIdx * itemHeight;

  let selectedNode = null;
  const paint3D = () => {
    const center = colEl.scrollTop / itemHeight;
    const nearest = Math.max(0, Math.min(values.length - 1, Math.round(center)));

    // Обновляем только видимое окно (±5 от центра) для плавных 60 fps даже на 120+ строках.
    const lo = Math.max(0, nearest - 5);
    const hi = Math.min(nodes.length - 1, nearest + 5);
    for (let i = lo; i <= hi; i += 1) {
      const d = i - center;
      const ad = Math.abs(d);
      const clamped = Math.max(-3.5, Math.min(3.5, d));
      const rotX = -clamped * 20;
      const scale = Math.max(0.76, 1 - ad * 0.055);
      const opacity = ad < 0.45 ? 1 : Math.max(0.12, 0.62 - (ad - 0.5) * 0.19);
      const node = nodes[i];
      node.style.transform = `perspective(280px) rotateX(${rotX.toFixed(1)}deg) scale(${scale.toFixed(3)})`;
      node.style.opacity = opacity.toFixed(2);
    }
    // На быстром броске центр прыгает дальше окна перерисовки — снимаем выбор со старой строки явно.
    if (selectedNode !== nodes[nearest]) {
      selectedNode?.classList.remove('selected');
      selectedNode?.setAttribute('aria-selected', 'false');
      selectedNode = nodes[nearest];
      selectedNode.classList.add('selected');
      selectedNode.setAttribute('aria-selected', 'true');
    }
    return nearest;
  };

  paint3D();

  let raf = 0;
  let lastHaptic = 0;

  // Экран перерисовывается целиком, и отложенный кадр может прийти уже после того,
  // как колонку выкинули из DOM. У отсоединённого элемента scrollTop = 0, и без этой
  // проверки барабан «выбрал» бы первое значение и затёр черновик (0 кг × 1).
  colEl.addEventListener('scroll', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (!colEl.isConnected) return;
      const nearest = paint3D();
      if (nearest !== currentIdx) {
        currentIdx = nearest;
        // На быстром броске щелчков десятки в секунду — хаптику прореживаем.
        const now = performance.now();
        if (now - lastHaptic > 40) {
          lastHaptic = now;
          haptic('light');
        }
        onChange?.(values[nearest]);
      }
    });
  }, { passive: true });

  // Клавиатура: стрелки двигают на строку, Enter открывает ручной ввод.
  colEl.addEventListener('keydown', (e) => {
    const delta = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (delta) {
      e.preventDefault();
      const idx = Math.max(0, Math.min(values.length - 1, currentIdx + delta));
      colEl.scrollTo({ top: idx * itemHeight, behavior: 'smooth' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      onTapCenter?.();
    }
  });

  // Клик по строке: если это центр — ручной ввод; если соседняя — плавно докрутить.
  let dragged = false;
  colEl.addEventListener('click', (e) => {
    if (dragged) { dragged = false; return; }
    const item = e.target.closest('.wheel-item');
    if (!item) return;
    const idx = Number(item.dataset.idx);
    if (idx === currentIdx) {
      onTapCenter?.();
    } else {
      colEl.scrollTo({ top: idx * itemHeight, behavior: 'smooth' });
    }
  });

  // На десктопе позволяем крутить барабан перетаскиванием мыши (на телефоне работает
  // нативный touch scroll + scroll-snap без вмешательства JS).
  // PointerCapture берём только после реального сдвига (>4px), иначе браузер
  // перенаправляет событие click на colEl и клик по .wheel-item теряется.
  let mouseDown = false;
  let captured = false;
  let startY = 0;
  let startScroll = 0;
  colEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    mouseDown = true;
    captured = false;
    dragged = false;
    startY = e.clientY;
    startScroll = colEl.scrollTop;
  });
  colEl.addEventListener('pointermove', (e) => {
    if (!mouseDown) return;
    const dy = e.clientY - startY;
    if (Math.abs(dy) > 4) {
      dragged = true;
      if (!captured) {
        captured = true;
        colEl.setPointerCapture(e.pointerId);
      }
    }
    if (dragged) colEl.scrollTop = startScroll - dy;
  });
  const endMouse = () => {
    if (!mouseDown) return;
    mouseDown = false;
    captured = false;
    if (dragged) {
      const target = Math.round(colEl.scrollTop / itemHeight) * itemHeight;
      colEl.scrollTo({ top: target, behavior: 'smooth' });
    }
  };
  colEl.addEventListener('pointerup', endMouse);
  colEl.addEventListener('pointercancel', endMouse);
}
