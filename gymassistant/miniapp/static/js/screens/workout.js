/**
 * Активная тренировка.
 *
 * Экран работает в двух режимах:
 * - Обычный подход: таблица подходов + два полукруглых контрола в стиле Apple
 *   Sleep Dial (Вес и Повторения друг под другом) с точным шагом и инерцией.
 * - Круговой блок (Вариант B): доска всех станций круга сразу + быстрый зачёт «✓»
 *   в 1 тап + свободный порядок (тап по любой станции) + компактная плашка отдыха
 *   внутри круга + компактные полукруги внизу.
 *
 * Источник правды — сервер. После каждого подхода и правки сервер возвращает
 * полное состояние тренировки, и экран перерисовывается целиком.
 */
import { api } from './../api.js';
import { dialSVG, wireDial } from './../dial.js';
import * as rest from './../rest.js';
import { go } from './../router.js';
import { confirm, haptic, mainButton, mainButtonProgress } from './../tg.js';
import {
  act, clock, escape, fieldError, on, onAction, onAll, plural, q, render, run, sheet, toast, volume, weight,
} from './../ui.js';

let state = null;
let unsubscribe = null;
/** Одноразовый флаг: отдых только что дошёл до нуля в открытом приложении. */
let justRested = false;
/** Выбранная станция в круговом блоке (по умолчанию — текущая с сервера). */
let selectedStationId = null;
/** Текущие значения полукругов для активного упражнения/станции. */
let draft = { exerciseId: null, weight: 0, reps: 10 };

const DEFAULT_STEP = 2.5;
const BODYWEIGHT = 'bodyweight';
const STACK = 'stack';
const STEP_PRESETS = [1, 1.25, 2, 2.5, 5, 7, 7.5, 10];

/** Пояс надет: id упражнения со своим весом, для которого раскрыли полукруг веса. */
let beltOn = null;

export async function workoutScreen(params, stale) {
  const dayId = params?.dayId;

  state = dayId
    ? await api.training.start(Number(dayId))
    : await api.training.state();
  if (stale?.()) return;

  if (!state.session_id) {
    return go('/', { replace: true });
  }

  rest.sync(state.rest);
  draw();
}

/* ---------------------------------------------------------------- helpers */

function activeExercise() {
  if (state.circuit) {
    const stations = state.circuit.stations;
    const picked = stations.find((s) => s.exercise.id === selectedStationId && !s.done);
    if (picked) return picked.exercise;
    const first = stations.find((s) => !s.done) || stations[0];
    selectedStationId = first.exercise.id;
    return first.exercise;
  }
  return state.current?.exercise || null;
}

function isBodyweight(ex) {
  return ex?.equipment === BODYWEIGHT;
}

function isStack(ex) {
  return ex?.equipment === STACK;
}

function stepOf(ex) {
  return ex?.step ?? DEFAULT_STEP;
}

function showsWeightFor(ex) {
  if (!isBodyweight(ex)) return true;
  if (beltOn === ex.id) return true;
  if (state.sets.some((s) => s.exercise_id === ex.id && s.weight > 0)) return true;
  return (ex.prev || []).some((s) => s.weight > 0);
}

function previousSetFor(ex, setNumber) {
  const prev = ex?.prev || [];
  if (!prev.length) return null;
  return prev[setNumber - 1] || prev[prev.length - 1];
}

function startingWeightFor(ex, setNumber) {
  const today = state.sets.filter((s) => s.exercise_id === ex.id && !s.skipped);
  if (today.length) return today[today.length - 1].weight;
  if (ex.suggest) return ex.suggest.weight;
  const prev = previousSetFor(ex, setNumber);
  return prev?.weight ?? (isBodyweight(ex) ? 0 : (isStack(ex) ? stepOf(ex) * 4 : 20));
}

function startingRepsFor(ex, setNumber) {
  const prev = previousSetFor(ex, setNumber);
  return prev?.reps ?? ex.reps ?? 10;
}

function initDraft(ex, setNumber) {
  draft = {
    exerciseId: ex.id,
    weight: startingWeightFor(ex, setNumber),
    reps: startingRepsFor(ex, setNumber),
  };
}

/**
 * Форматирование подхода.
 * Для блока (stack) — число без «кг» и без «блоков» (на плитках может быть что угодно).
 */
function setValue(kg, reps, ex, unit = true) {
  if (isStack(ex)) {
    return kg > 0 ? `${weight(kg)} × ${reps}` : plural(reps, 'раз', 'раза', 'раз');
  }
  const suffix = unit ? ' кг' : '';
  if (!isBodyweight(ex)) return `${weight(kg)}${suffix} × ${reps}`;
  return kg > 0 ? `+${weight(kg)}${suffix} × ${reps}` : plural(reps, 'раз', 'раза', 'раз');
}

function unitOf(ex) {
  return isStack(ex) ? '' : 'кг';
}

function words() {
  return state.current?.is_circuit
    ? { title: 'Круг', one: 'круг', few: 'круга', many: 'кругов' }
    : { title: 'Подход', one: 'подход', few: 'подхода', many: 'подходов' };
}

function remainingFor(exId) {
  const planned = state.plan.filter((s) => s.exercise_id === exId).length;
  const done = state.sets.filter((s) => s.exercise_id === exId).length;
  return Math.max(0, planned - done);
}

/**
 * Отдых внутри круга (между станциями) не должен перекрывать доску станций
 * полноэкранным кольцом. Полноэкранное кольцо остаётся для обычной тренировки
 * и длинного отдыха между кругами.
 */
function isIntraCircuitRest() {
  if (!state.circuit) return false;
  return state.circuit.stations.some((s) => s.done);
}

/* ---------------------------------------------------------------- маршрутизация вида */

function draw() {
  unsubscribe?.();
  unsubscribe = null;

  if (state.finished) return drawFinished();
  if (rest.isResting() && !isIntraCircuitRest()) return drawRest();
  if (state.circuit) return drawCircuit();
  return drawEntry();
}

/* ---------------------------------------------------------------- обычная тренировка */

function drawEntry() {
  const { current } = state;
  const ex = current.exercise;
  const prev = previousSetFor(ex, current.set_number);

  initDraft(ex, current.set_number);

  const restedBanner = justRested;
  justRested = false;
  const hasWeight = showsWeightFor(ex);
  const wStep = stepOf(ex);
  const wUnit = unitOf(ex);

  render(`
    ${restedBanner ? '<div class="go-banner" role="status" aria-live="polite">Отдых окончен — пора!</div>' : ''}
    <div class="overline flush">${position(current)}</div>

    <div class="exercise-name">${escape(ex.name)}</div>
    ${recordLine(ex, prev)}
    ${progressionNote(ex)}

    ${setTable(ex, current)}

    ${hasWeight ? `
      <div class="dial-card mt-3">
        <div class="dial-head">
          <span class="dial-label">${isStack(ex) ? 'Нагрузка' : (isBodyweight(ex) ? 'Доп. вес, кг' : 'Вес, кг')}</span>
          <div class="dial-controls">
            <button type="button" class="dial-pill" data-nudge="weight" data-dir="-1" aria-label="Уменьшить на ${wStep}">−${wStep}</button>
            <button type="button" class="dial-pill accent" id="step-chip" aria-label="Изменить шаг веса">шаг ${wStep} ▾</button>
            <button type="button" class="dial-pill" data-nudge="weight" data-dir="1" aria-label="Увеличить на ${wStep}">+${wStep}</button>
          </div>
        </div>
        <div class="dial-stage" id="dial-weight" data-swipe="off">
          ${renderWeightDial(ex, prev, false)}
        </div>
      </div>
    ` : '<button class="btn quiet mt-3" id="belt">+ отягощение</button>'}

    <div class="dial-card mt-3">
      <div class="dial-head">
        <span class="dial-label">Повторения</span>
        <div class="dial-controls">
          <button type="button" class="dial-pill" data-nudge="reps" data-dir="-1" aria-label="Минус 1 повторение">−1</button>
          <button type="button" class="dial-pill" data-nudge="reps" data-dir="1" aria-label="Плюс 1 повторение">+1</button>
        </div>
      </div>
      <div class="dial-stage" id="dial-reps" data-swipe="off">
        ${renderRepsDial(ex, prev, false)}
      </div>
    </div>

    ${nextUpCue()}
    ${planFold()}

    <div class="workout-secondary mt-4">
      <button class="btn quiet" id="skip">${skipLabel(ex.id)}</button>
      <button class="btn quiet" id="finish">Закончить тренировку</button>
    </div>
  `);

  if (restedBanner) {
    const banner = q('.go-banner');
    if (banner) setTimeout(() => banner.classList.add('gone'), 3500);
  }

  bindDials(ex, prev, false);
  bindSetRows(ex);

  on('#belt', 'click', () => {
    beltOn = ex.id;
    draw();
  });
  on('#skip', 'click', () => skip(ex));
  act(q('#finish'), finish);

  mainButton(submitLabel(ex), submitSet);
}

/* ---------------------------------------------------------------- круговая (Вариант B) */

function drawCircuit() {
  const { circuit } = state;
  const ex = activeExercise();
  const prev = previousSetFor(ex, circuit.round_number);

  initDraft(ex, circuit.round_number);

  const hasWeight = showsWeightFor(ex);
  const wStep = stepOf(ex);
  const resting = rest.isResting();
  const restedBanner = justRested;
  justRested = false;

  render(`
    ${restedBanner ? '<div class="go-banner" role="status" aria-live="polite">Отдых окончен — пора!</div>' : ''}

    <div class="circuit-top">
      <div>
        <div class="overline flush">Круг ${circuit.round_number} из ${circuit.total_rounds}</div>
        <div class="hint">${circuit.stations.filter((s) => s.done).length} из ${circuit.stations.length} станций</div>
      </div>
      <div id="circuit-rest-slot">
        ${resting ? `
          <button type="button" class="circuit-rest-pill" id="circuit-rest-stop">
            <span class="num" id="circuit-rest-clock">Отдых ${clock(rest.secondsLeft())}</span> · Стоп
          </button>
        ` : ''}
      </div>
    </div>

    <div class="circuit-board mt-3">
      ${circuit.stations.map((st) => {
        const sEx = st.exercise;
        const isAct = sEx.id === ex.id && !st.done;
        const planW = startingWeightFor(sEx, circuit.round_number);
        const planR = startingRepsFor(sEx, circuit.round_number);
        const sub = st.done
          ? (st.skipped ? 'пропущен' : setValue(st.set.weight, st.set.reps, sEx))
          : setValue(planW, planR, sEx);

        return `
          <div class="circuit-station${isAct ? ' active' : ''}${st.done ? ' done' : ''}"
               data-station="${sEx.id}"
               ${st.set ? `data-set="${st.set.id}" data-weight="${st.set.weight}" data-reps="${st.set.reps}"` : ''}>
            <div class="grow">
              <div class="title">${escape(sEx.name)}</div>
              <div class="sub num">${sub}</div>
            </div>
            ${st.done
              ? `<span class="station-mark">${st.skipped ? '—' : '✓'}</span>`
              : `<button type="button" class="station-quick${isAct ? ' primary' : ''}"
                         data-quick="${sEx.id}" data-qw="${planW}" data-qr="${planR}"
                         aria-label="Засчитать ${escape(sEx.name)} по плану">✓</button>`}
          </div>
        `;
      }).join('')}
    </div>

    <!-- Нижний док с компактными Apple-полукругами для выбранной станции -->
    <div class="circuit-dock mt-3">
      <div class="dial-head">
        <span class="lead grow">${escape(ex.name)}</span>
        ${hasWeight ? `
          <div class="dial-controls">
            <button type="button" class="dial-pill" data-nudge="weight" data-dir="-1">−${wStep}</button>
            <button type="button" class="dial-pill accent" id="step-chip">шаг ${wStep} ▾</button>
            <button type="button" class="dial-pill" data-nudge="weight" data-dir="1">+${wStep}</button>
          </div>
        ` : '<button type="button" class="dial-pill" id="belt">+ вес</button>'}
      </div>

      ${progressionNote(ex)}

      ${hasWeight ? `
        <div class="dial-stage" id="dial-weight" data-swipe="off">
          ${renderWeightDial(ex, prev, true)}
        </div>
      ` : ''}

      <div class="dial-head mt-2">
        <span class="dial-label">Повторения</span>
        <div class="dial-controls">
          <button type="button" class="dial-pill" data-nudge="reps" data-dir="-1">−1</button>
          <button type="button" class="dial-pill" data-nudge="reps" data-dir="1">+1</button>
        </div>
      </div>
      <div class="dial-stage" id="dial-reps" data-swipe="off">
        ${renderRepsDial(ex, prev, true)}
      </div>
    </div>

    ${planFold()}

    <div class="workout-secondary mt-4">
      <button class="btn quiet" id="skip">${skipLabel(ex.id)}</button>
      <button class="btn quiet" id="finish">Закончить тренировку</button>
    </div>
  `);

  if (restedBanner) {
    const banner = q('.go-banner');
    if (banner) setTimeout(() => banner.classList.add('gone'), 3500);
  }

  // Живой отсчёт компактной плашки отдыха внутри круга.
  if (resting) {
    const clockEl = q('#circuit-rest-clock');
    unsubscribe = rest.onTick((left) => {
      if (!clockEl || !document.body.contains(clockEl)) {
        unsubscribe?.();
        unsubscribe = null;
        return;
      }
      if (left <= 0) {
        justRested = true;
        draw();
        return;
      }
      clockEl.textContent = `Отдых ${clock(left)}`;
    });

    on('#circuit-rest-stop', 'click', async () => {
      await rest.stop();
      draw();
    });
  }

  // Переключение станции или правка уже записанной.
  onAll('[data-station]', 'click', (node, e) => {
    if (e.target.closest('[data-quick]')) return;
    const id = Number(node.dataset.station);
    const st = circuit.stations.find((s) => s.exercise.id === id);
    if (!st) return;
    if (st.done && st.set) {
      openEditSetSheet(st.set.id, st.exercise, st.set.weight, st.set.reps, st.skipped);
      return;
    }
    if (selectedStationId !== id) {
      selectedStationId = id;
      haptic('light');
      drawCircuit();
    }
  });

  // Быстрый зачёт станции по плану в 1 тап.
  onAction('[data-quick]', async (node) => {
    const exId = Number(node.dataset.quick);
    const w = parseFloat(node.dataset.qw) || 0;
    const r = parseInt(node.dataset.qr, 10) || 1;
    await logSetPayload(exId, w, r);
  });

  bindDials(ex, prev, true);

  on('#belt', 'click', () => {
    beltOn = ex.id;
    drawCircuit();
  });
  on('#skip', 'click', () => skip(ex));
  act(q('#finish'), finish);

  mainButton(submitLabel(ex), submitSet);
}

/* ---------------------------------------------------------------- полукруги */

function weightDelta(ex, prev) {
  if (!prev) return { text: '', cls: '' };
  const diff = Math.round((draft.weight - prev.weight) * 100) / 100;
  if (diff === 0) return { text: 'как в прошлый раз', cls: '' };
  const u = unitOf(ex);
  return {
    text: `${diff > 0 ? '+' : '−'}${weight(Math.abs(diff))}${u ? ` ${u}` : ''} к прошлому разу`,
    cls: diff > 0 ? 'up' : 'down',
  };
}

function repsDelta(ex, prev) {
  if (!prev) return { text: ex.reps ? `план ${ex.reps}` : '', cls: '' };
  const diff = draft.reps - prev.reps;
  if (diff === 0) return { text: `как в прошлый раз`, cls: '' };
  return {
    text: `${diff > 0 ? '+' : '−'}${plural(Math.abs(diff), 'повторение', 'повторения', 'повторений')} к прошлому разу`,
    cls: diff > 0 ? 'up' : 'down',
  };
}

function renderWeightDial(ex, prev, compact) {
  const d = weightDelta(ex, prev);
  return dialSVG({
    value: draft.weight,
    step: stepOf(ex),
    min: 0,
    max: 300,
    unit: unitOf(ex),
    sub: compact ? '' : d.text,
    subClass: d.cls,
    compact,
  });
}

function renderRepsDial(ex, prev, compact) {
  const d = repsDelta(ex, prev);
  return dialSVG({
    value: draft.reps,
    step: 1,
    min: 1,
    max: 100,
    unit: compact ? 'повт' : '',
    sub: compact ? '' : d.text,
    subClass: d.cls,
    compact,
  });
}

function submitLabel(ex) {
  const val = showsWeightFor(ex)
    ? setValue(draft.weight, draft.reps, ex)
    : plural(draft.reps, 'раз', 'раза', 'раз');
  return `Записать · ${val}`;
}

function bindDials(ex, prev, compact) {
  const wStage = q('#dial-weight');
  const rStage = q('#dial-reps');

  const refreshWeight = () => {
    if (wStage) wStage.innerHTML = renderWeightDial(ex, prev, compact);
    mainButton(submitLabel(ex), submitSet);
  };
  const refreshReps = () => {
    if (rStage) rStage.innerHTML = renderRepsDial(ex, prev, compact);
    mainButton(submitLabel(ex), submitSet);
  };

  if (wStage) {
    wireDial(wStage, {
      get: () => draft.weight,
      set: (v) => { draft.weight = v; },
      getStep: () => stepOf(ex),
      min: 0,
      max: 300,
      pxPerStep: 14,
      onUpdate: refreshWeight,
      onTapNumber: () => openManualInput('weight', ex, refreshWeight),
    });
  }

  if (rStage) {
    wireDial(rStage, {
      get: () => draft.reps,
      set: (v) => { draft.reps = v; },
      getStep: () => 1,
      min: 1,
      max: 100,
      pxPerStep: 16,
      onUpdate: refreshReps,
      onTapNumber: () => openManualInput('reps', ex, refreshReps),
    });
  }

  onAll('[data-nudge]', 'click', (node) => {
    const dir = Number(node.dataset.dir);
    haptic('light');
    if (node.dataset.nudge === 'weight') {
      const s = stepOf(ex);
      draft.weight = Math.max(0, Math.min(300, Math.round((draft.weight + dir * s) * 100) / 100));
      refreshWeight();
    } else {
      draft.reps = Math.max(1, Math.min(100, draft.reps + dir));
      refreshReps();
    }
  });

  on('#step-chip', 'click', () => openStepSheet(ex));
}

function openManualInput(kind, ex, onApply) {
  const isW = kind === 'weight';
  const form = sheet(`
    <h2>${isW ? (isStack(ex) ? 'Нагрузка' : 'Вес, кг') : 'Повторения'}</h2>
    <div class="field">
      <input type="number" id="manual-val"
             inputmode="${isW ? 'decimal' : 'numeric'}"
             step="${isW ? stepOf(ex) : 1}"
             value="${isW ? weight(draft.weight) : draft.reps}">
    </div>
    <button class="btn" id="manual-ok">Готово</button>
  `);
  const input = form.node.querySelector('#manual-val');
  setTimeout(() => { input.focus(); input.select(); }, 80);

  const apply = () => {
    const val = isW ? parseFloat(input.value.replace(',', '.')) : parseInt(input.value, 10);
    if (isW ? !(val >= 0 && val <= 1000) : !(val >= 1 && val <= 1000)) {
      return fieldError(input, isW ? 'Введите число от 0 до 1000' : 'Минимум 1 повторение');
    }
    if (isW) draft.weight = Math.round(val * 100) / 100;
    else draft.reps = val;
    form.close();
    haptic('light');
    onApply();
  };

  form.node.querySelector('#manual-ok').onclick = apply;
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
}

function openStepSheet(ex) {
  const current = stepOf(ex);
  const form = sheet(`
    <h2>Шаг выбора веса</h2>
    <p class="hint">Сохранится для «${escape(ex.name)}» и обновит подсказку прогрессии.</p>
    <div class="step-grid mt-3">
      ${STEP_PRESETS.map((s) => `
        <button type="button" class="step-choice${s === current ? ' on' : ''}" data-pick-step="${s}">
          ${s}${isStack(ex) ? '' : ' кг'}
        </button>
      `).join('')}
    </div>
    <button type="button" class="btn secondary mt-3" data-pick-step="0">По снаряду (авто)</button>
  `);

  form.node.querySelectorAll('[data-pick-step]').forEach((btn) => {
    act(btn, async () => {
      const chosen = Number(btn.dataset.pickStep);
      await api.exercises.update(ex.id, { weight_step: chosen });
      state = await api.training.state();
      form.close();
      haptic('success');
      toast(chosen ? `Шаг: ${chosen}${isStack(ex) ? '' : ' кг'}` : 'Шаг сброшен на снаряд', 'info');
      draw();
    });
  });
}

/* ---------------------------------------------------------------- блоки экрана */

function setTable(ex, current) {
  const done = state.sets.filter((s) => s.exercise_id === ex.id);
  const before = ex.prev || [];
  const word = words().title;

  const rows = [];
  for (let i = 0; i < current.total_sets; i += 1) {
    const fact = done[i];
    const name = `<span class="grow">${word} ${i + 1}</span>`;

    if (fact) {
      rows.push(`
        <button class="set-row ${fact.skipped ? 'skipped' : 'done'}"
                data-set="${fact.id}" data-weight="${fact.weight}" data-reps="${fact.reps}">
          <span class="mark">${fact.skipped ? '—' : '✓'}</span>
          ${name}
          <span class="v">${fact.skipped ? 'пропущен' : setValue(fact.weight, fact.reps, ex)}</span>
        </button>
      `);
      continue;
    }

    const now = i + 1 === current.set_number;
    const was = before[i];

    rows.push(`
      <div class="set-row${now ? ' now' : ''}">
        <span class="mark">${now ? '●' : '·'}</span>
        ${name}
        ${now
          ? '<span class="pill on">сейчас</span>'
          : `<span class="v was">${was ? `было ${setValue(was.weight, was.reps, ex, false)}` : ''}</span>`}
      </div>
    `);
  }

  return `
    <div class="sets">${rows.join('')}</div>
    ${done.length ? '<div class="hint mt-2">Нажмите на записанный подход, чтобы исправить</div>' : ''}
  `;
}

function position(current) {
  if (!current.is_circuit) {
    return `подход ${current.set_number} из ${current.total_sets}`;
  }
  const round = `круг ${current.round_number} из ${current.total_rounds}`;
  return current.total_exercises > 1
    ? `${round} · упражнение ${current.exercise_number} из ${current.total_exercises}`
    : round;
}

function progressionNote(ex) {
  const hint = ex.suggest;
  if (!hint || hint.action === 'hold') return '';
  const today = state.sets.some((s) => s.exercise_id === ex.id && !s.skipped);
  if (today) return '';

  if (hint.action === 'up') {
    return '<div class="suggest-note up">↑ Повышаем вес · две тренировки по плану</div>';
  }
  if (hint.action === 'down') {
    return '<div class="suggest-note down">↓ Разгрузка · два тяжёлых дня подряд</div>';
  }
  return '';
}

function nextUpCue() {
  const { current } = state;
  const upcoming = state.plan.filter((s) => !s.done);
  const nextStep = upcoming[1];

  if (!nextStep) {
    return '<div class="next-cue">Последний подход тренировки</div>';
  }
  if (nextStep.exercise_id === current.exercise.id) return '';
  return `<div class="next-cue">Дальше: <b>${escape(nextStep.name)}</b></div>`;
}

function recordLine(ex, previous) {
  const value = ex.record;
  if (!value || value <= (previous?.weight ?? 0)) return '';
  const shown = isStack(ex) ? weight(value) : `${weight(value)} кг`;
  return `<div class="meta">рекорд <b>${shown}</b></div>`;
}

function planFold() {
  const left = state.plan.filter((s) => !s.done).length;
  let seenNow = false;

  return `
    <details class="fold">
      <summary>
        <span class="grow">План тренировки</span>
        <span class="sub">${left
          ? `ещё ${plural(left, 'подход', 'подхода', 'подходов')}`
          : 'всё сделано'}</span>
        <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
             aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
      </summary>
    ${state.plan.map((step) => {
      const isNow = !step.done && !seenNow;
      if (isNow) seenNow = true;
      const status = step.done ? 'done' : (isNow ? 'now' : '');
      const mark = step.done ? '✓' : (step.is_circuit ? '↻' : '·');
      const suffix = step.is_circuit
        ? `круг ${step.round_number}/${step.total_rounds}`
        : `подход ${step.set_number}/${step.total_sets}`;

      return `
        <div class="plan-item ${status}">
          <span class="mark">${mark}</span>
          <span class="grow">${escape(step.name)}</span>
          <span class="num">${suffix}</span>
        </div>
      `;
    }).join('')}
    </details>
  `;
}

/* ---------------------------------------------------------------- отдых и финал */

function drawRest() {
  const next = state.current;
  const R = 76;
  const C = 2 * Math.PI * R;
  const initialLeft = rest.secondsLeft();
  const urgent = initialLeft > 0 && initialLeft <= 10;
  const ex = next?.exercise;
  const prev = ex ? previousSetFor(ex, next.set_number) : null;
  const nextTarget = ex
    ? setValue(startingWeightFor(ex, next.set_number), prev?.reps ?? ex.reps, ex)
    : '';
  const stepText = next?.is_circuit
    ? `круг ${next.round_number} из ${next.total_rounds}`
    : `подход ${next?.set_number} из ${next?.total_sets}`;

  render(`
    <div class="rest-screen${urgent ? ' urgent' : ''}">
      <div class="rest-top">
        <div class="overline flush center" id="rest-label">${urgent ? 'приготовьтесь' : 'отдых'}</div>

        <div class="ring${urgent ? ' urgent' : ''}" id="rest-ring" role="timer" aria-label="Осталось отдыха">
          <svg viewBox="0 0 168 168" aria-hidden="true">
            <circle class="bg" cx="84" cy="84" r="${R}"></circle>
            <circle class="fg" id="arc" cx="84" cy="84" r="${R}"
                    stroke-dasharray="${C}" stroke-dashoffset="0"></circle>
          </svg>
          <div class="clock" id="clock">${clock(initialLeft)}</div>
        </div>

        ${next ? `
          <div class="rest-next">
            <div class="hint">Дальше</div>
            <div class="lead">${escape(ex.name)}</div>
            <div class="hint num">${stepText} · ${nextTarget}</div>
          </div>
        ` : ''}
      </div>

      <div class="rest-actions">
        <p class="hint center">
          Можно закрыть приложение — бот напомнит в чате, когда отдых кончится.
        </p>
        <button class="btn outlined" id="add-minute">+1 минута</button>
        <button class="btn" id="skip">Закончить отдых</button>
      </div>
    </div>
  `);

  mainButton(null, null);

  const arc = document.getElementById('arc');
  const clockNode = document.getElementById('clock');
  const ringNode = document.getElementById('rest-ring');
  const labelNode = document.getElementById('rest-label');
  const screenNode = q('.rest-screen');

  unsubscribe = rest.onTick((left, total) => {
    if (!document.body.contains(clockNode)) {
      unsubscribe?.();
      unsubscribe = null;
      return;
    }

    clockNode.textContent = clock(left);
    arc.style.strokeDashoffset = total ? C * (1 - left / total) : 0;

    const isUrgent = left > 0 && left <= 10;
    ringNode?.classList.toggle('urgent', isUrgent);
    screenNode?.classList.toggle('urgent', isUrgent);
    if (labelNode) labelNode.textContent = isUrgent ? 'приготовьтесь' : 'отдых';

    if (left <= 0) {
      justRested = true;
      draw();
    }
  });

  // Явное «Закончить» — единственное место, где зовётся /api/rest/stop.
  on('#skip', 'click', async () => {
    await rest.stop();
    draw();
  });

  act(q('#add-minute'), async () => {
    haptic('light');
    const { rest: updated } = await api.rest.start(
      rest.secondsLeft() + 60,
      rest.nextUpText() || (next ? `${ex.name} — ${stepText}` : null),
    );
    rest.sync(updated);
    drawRest();
  });
}

function drawFinished() {
  const done = state.sets.filter((s) => !s.skipped);
  const totalVolume = done.reduce((sum, s) => sum + s.weight * s.reps, 0);

  const headline = totalVolume > 0
    ? [volume(totalVolume), 'поднято за сегодня']
    : [done.reduce((sum, s) => sum + s.reps, 0), 'повторений за сегодня'];

  render(`
    <div class="overline flush center">тренировка отработана</div>
    <div class="card accent center mt-3">
      <div class="display">${headline[0]}</div>
      <div class="hint mt-1">${headline[1]}</div>
    </div>
    <p class="hint center">${plural(done.length, 'подход', 'подхода', 'подходов')}</p>
  `);

  mainButton('Завершить', finishOnce);
}

/* ---------------------------------------------------------------- действия */

let busy = false;

async function finishOnce() {
  if (busy) return;
  busy = true;
  mainButtonProgress(true);
  try {
    await run(null, finish);
  } finally {
    busy = false;
    mainButtonProgress(false);
  }
}

async function logSetPayload(exerciseId, weightValue, repsValue) {
  if (busy) return;
  busy = true;
  mainButtonProgress(true);
  try {
    state = await api.training.addSet({
      session_id: state.session_id,
      exercise_id: exerciseId,
      weight: weightValue,
      reps: repsValue,
    });
    haptic('success');
    rest.sync(state.rest);
    draw();
  } catch (error) {
    toast(`Не записалось: ${error.message}`);
  } finally {
    busy = false;
    mainButtonProgress(false);
  }
}

async function submitSet() {
  const ex = activeExercise();
  if (!ex) return;
  const w = showsWeightFor(ex) ? draft.weight : 0;
  const r = draft.reps;
  if (!(w >= 0) || !(r >= 1)) {
    return toast('Проверьте вес и повторения');
  }
  await logSetPayload(ex.id, w, r);
}

function skipLabel(exId) {
  return remainingFor(exId) > 1 ? 'Пропустить подход…' : 'Пропустить подход';
}

async function skip(ex) {
  if (remainingFor(ex.id) > 1) return skipSheet(ex);
  await run(q('#skip'), () => sendSkip(ex.id, false));
}

async function sendSkip(exerciseId, whole, form) {
  try {
    state = await api.training.skip(state.session_id, exerciseId, whole);
  } catch (error) {
    form?.close();
    toast(`Не удалось пропустить: ${error.message}`);
    return;
  }

  form?.close();
  haptic('warning');
  rest.sync(state.rest);
  draw();
}

function skipSheet(ex) {
  const { one, few, many } = words();
  const rem = remainingFor(ex.id);
  const form = sheet(`
    <h2>Пропустить</h2>
    <p class="hint">${escape(ex.name)}</p>

    <button class="btn secondary mt-4" id="skip-one">Только этот ${one}</button>
    <button class="btn secondary mt-2" id="skip-all">
      Всё упражнение · ${plural(rem, one, few, many)}
    </button>

    <p class="hint mt-3">
      Пропущенное остаётся в тренировке, но не идёт ни в объём, ни в рекорды.
    </p>
  `);

  act(form.node.querySelector('#skip-one'), () => sendSkip(ex.id, false, form));
  act(form.node.querySelector('#skip-all'), () => sendSkip(ex.id, true, form));
}

function bindSetRows(ex) {
  onAction('.set-row.done, .set-row.skipped', (node) => {
    const id = Number(node.dataset.set);
    const wasSkipped = node.classList.contains('skipped');
    openEditSetSheet(id, ex, Number(node.dataset.weight), Number(node.dataset.reps), wasSkipped);
  });
}

function openEditSetSheet(id, ex, rawWeight, rawReps, wasSkipped) {
  const prev = previousSetFor(ex, state.current?.set_number || 1);
  const currentWeight = wasSkipped ? (prev?.weight ?? (isBodyweight(ex) ? 0 : 20)) : rawWeight;
  const currentReps = wasSkipped ? (prev?.reps ?? ex.reps ?? 10) : rawReps;

  const form = sheet(`
    <h2>${wasSkipped ? 'Всё-таки сделал' : 'Исправить подход'}</h2>
    ${wasSkipped ? '<p class="hint">Подход перестанет считаться пропущенным.</p>' : ''}
    <div class="field">
      <label for="edit-weight">${isStack(ex) ? 'Нагрузка' : (isBodyweight(ex) ? 'Доп. вес, кг' : 'Вес, кг')}</label>
      <input type="number" id="edit-weight"
             inputmode="decimal" step="${stepOf(ex)}"
             value="${weight(currentWeight)}">
    </div>
    <div class="field">
      <label for="edit-reps">Повторения</label>
      <input type="number" id="edit-reps" inputmode="numeric" value="${currentReps}">
    </div>
    <button class="btn" id="save">Сохранить</button>
    <button class="btn danger mt-2" id="remove">Удалить подход</button>
  `);

  act(form.node.querySelector('#save'), async () => {
    const weightInput = form.node.querySelector('#edit-weight');
    const repsInput = form.node.querySelector('#edit-reps');
    const newWeight = parseFloat(weightInput.value.replace(',', '.')) || 0;
    const newReps = parseInt(repsInput.value, 10);

    const ok = fieldError(weightInput, newWeight >= 0 ? '' : 'Вес не может быть отрицательным')
      & fieldError(repsInput, newReps >= 1 ? '' : 'Минимум 1 повторение');
    if (!ok) return;

    state = await api.training.editSet(id, newWeight, newReps);
    form.close();
    haptic('success');
    draw();
  });

  act(form.node.querySelector('#remove'), async () => {
    if (!await confirm('Удалить подход? Его придётся записать заново.')) return;
    state = await api.training.deleteSet(id);
    form.close();
    haptic('warning');
    draw();
  });
}

async function finish() {
  const partial = !state.finished;
  const question = partial
    ? 'Тренировка не доделана. Всё равно завершить?'
    : 'Завершить тренировку?';

  if (!await confirm(question)) return;

  const summary = await api.training.finish(state.session_id);
  await rest.stop({ silent: true });

  haptic('success');
  mainButton(null, null);

  render(`
    <div class="overline flush center">готово</div>
    <div class="card accent center mt-3">
      <div class="display">${volume(summary.volume)}</div>
      <div class="hint mt-1">общий объём</div>
    </div>
    <p class="hint center">
      ${plural(summary.sets, 'подход', 'подхода', 'подходов')} ·
      ${plural(summary.exercises, 'упражнение', 'упражнения', 'упражнений')}
    </p>
    <button class="btn mt-4" id="home">На главную</button>
  `);

  on('#home', 'click', () => go('/'));
}
