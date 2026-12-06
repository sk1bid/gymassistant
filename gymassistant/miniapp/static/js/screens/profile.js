/**
 * Профиль, история и прогресс.
 *
 * История в боте была списком с пагинацией по пять штук, а её кнопки ссылались на UUID
 * из модульного словаря (utils/temporary_storage.py): словарь не чистился, тёк, и после
 * рестарта пода все кнопки истории умирали. Здесь id тренировки просто лежит в адресе.
 *
 * Графики — то, чего в чате не было в принципе: рисовать линию прогресса символами
 * никто не стал, поэтому от всей истории пользователю доставался плоский список чисел.
 */
import { api, cached } from './../api.js';
import { go } from './../router.js';
import { haptic } from './../tg.js';
import {
  act, escape, fieldError, formatDate, on, onAction, plural, q, render, same, sheet, shortDate, toast, volume, weight,
} from './../ui.js';

const ACTIVITY_PATH = 'api/stats/activity?weeks=18';

export async function profileScreen(_params, stale) {
  // Мгновенная отрисовка из последнего ответа, свежий — следом. См. home.js.
  const known = cached('api/profile');
  // Снимок ДО запроса: api.activity() перезапишет кэш, и сравнивать было бы не с чем.
  const knownActivity = cached(ACTIVITY_PATH);

  if (known) paintProfile(known, knownActivity);

  // Календарь не должен ронять экран: профиль обязан открыться и без него.
  const [data, activity] = await Promise.all([
    api.profile(),
    api.activity().catch(() => null),
  ]);
  if (stale?.()) return;

  if (!known || !same([known, knownActivity], [data, activity])) {
    paintProfile(data, activity);
  }
}

function paintProfile(data, activity) {
  render(`
    <h1>Профиль</h1>

    <div class="row">
      <div class="grow">
        <div class="lead">${escape(data.user.name)}</div>
        <div class="hint num">${weight(data.user.weight)} кг</div>
      </div>
      <button class="btn secondary small" id="edit">Изменить</button>
    </div>

    <div class="section-title">Всего</div>
    <div class="stats">
      ${stat(data.total.sessions, 'тренировок')}
      ${stat(data.total.sets, 'подходов')}
      ${stat(volume(data.total.volume), 'поднято')}
    </div>

    ${heatmap(activity)}

    <div class="section-title">Разделы</div>

    <!-- Программы стоят первыми: из трёх разделов это единственный, где что-то
         настраивают, — остальные два только показывают уже накопленное. -->
    <button class="list-item" data-go="/programs">
      <span class="grow"><span class="title">Программы</span><br>
        <span class="sub">${programsSub(data.programs)}</span></span>
      <span class="chev">›</span>
    </button>

    <button class="list-item" data-go="/records">
      <span class="grow"><span class="title">Рекорды</span><br>
        <span class="sub">Личные максимумы и прогресс</span></span>
      <span class="chev">›</span>
    </button>

    <button class="list-item" data-go="/history">
      <span class="grow"><span class="title">История тренировок</span><br>
        <span class="sub">${plural(data.total.sessions, 'тренировка', 'тренировки', 'тренировок')}</span></span>
      <span class="chev">›</span>
    </button>

    <!-- Последней: единственная строка, которая настраивает не приложение, а бота. -->
    <button class="list-item" data-go="/notifications">
      <span class="grow"><span class="title">Уведомления</span><br>
        <span class="sub">Напоминания о тренировке и серии</span></span>
      <span class="chev">›</span>
    </button>
  `);

  onAction('[data-go]', (node) => go(node.dataset.go));
  wireHeatmap();

  on('#edit', 'click', () => {
    const form = sheet(`
      <h2>Профиль</h2>
      <div class="field">
        <label for="name">Имя</label>
        <input type="text" id="name" maxlength="20" autocomplete="given-name" value="${escape(data.user.name)}">
      </div>
      <div class="field">
        <label for="weight">Вес, кг</label>
        <input type="number" id="weight" inputmode="decimal" step="0.5" min="20" max="400" value="${weight(data.user.weight)}">
      </div>
      <button class="btn" id="save">Сохранить</button>
    `);

    act(form.node.querySelector('#save'), async () => {
      const nameInput = form.node.querySelector('#name');
      const weightInput = form.node.querySelector('#weight');
      const name = nameInput.value.trim();
      const value = parseFloat(weightInput.value.replace(',', '.'));

      const ok = fieldError(nameInput, name ? '' : 'Введите имя')
        & fieldError(weightInput, value > 0 && value <= 400 ? '' : 'Введите вес от 1 до 400 кг');
      if (!ok) return;

      await api.updateProfile(name, value);
      form.close();
      haptic('success');
      toast('Профиль сохранён', 'info');
      profileScreen();
    });
  });
}

/**
 * Подпись строки «Программы».
 *
 * Имя активной программы, а не «N программ»: активная всегда одна, и знать
 * пользователь хочет именно её. Число программ — вторично и на экране списка видно.
 */
function programsSub(programs) {
  if (!programs) return 'Упражнения по дням недели';
  if (programs.active) return escape(programs.active);
  return programs.count
    ? plural(programs.count, 'программа', 'программы', 'программ') + ' · ни одна не активна'
    : 'Программы ещё нет';
}

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн',
                'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

/**
 * Календарь тренировок «квадратиками», как на GitHub.
 *
 * Сетка раскладывается по колонкам (grid-auto-flow: column) на семь строк, а сервер
 * отдаёт дни подряд начиная с понедельника — поэтому день недели совпадает с номером
 * строки сам собой, без единого вычисления на клиенте.
 */
function heatmap(activity) {
  if (!activity || !activity.days.length) return '';

  /*
    Насыщенность клетки — КВАРТИЛЬ дня среди своих же тренировочных дней, как на
    GitHub, а не доля от максимума.

    Доля от максимума проигрывает на выбросах: один марафонский день на 60 подходов
    прижимает обычные 15 к отметке 0.25, и вся карта уходит в самый бледный уровень —
    хотя эти 15 и есть типичная тренировка. Квартиль сравнивает день не с рекордом,
    а с распределением: цвет означает «больше половины моих дней», и шкала занята
    целиком при любом разбросе.

    Пороги считаются только по дням с тренировками: нули — это фон карты, а не
    нижняя четверть активности, иначе они утянули бы границы вниз.
  */
  const counts = activity.days.map((d) => d.sets).filter(Boolean).sort((a, b) => a - b);
  const at = (p) => counts[Math.min(counts.length - 1, Math.floor(counts.length * p))];
  const [q1, q2, q3] = [at(0.25), at(0.5), at(0.75)];

  const level = (sets) => {
    if (!sets) return 0;
    // Разброса нет — все тренировки одинаковы по объёму, и делить их не на что:
    // ровная средняя заливка честнее, чем сплошной первый квартиль.
    if (q1 === q3) return 3;
    if (sets <= q1) return 1;
    if (sets <= q2) return 2;
    if (sets <= q3) return 3;
    return 4;
  };

  const days = activity.days;
  const columns = Math.ceil(days.length / 7);

  /*
    Хвост текущей недели. Сервер отдаёт дни строго по сегодняшний, а сетка течёт
    по колонкам на семь строк — поэтому последняя колонка обрывалась на середине:
    в понедельник от неё оставался ровно один квадрат, да ещё и обведённый как
    «сегодня», и он висел над пустотой, читаясь как сбой отрисовки.

    Достраиваем недостающие дни на клиенте: данных в них нет и быть не может, это
    чистая геометрия сетки, и в ответе API таким клеткам делать нечего. Фон у них
    прозрачный, а не `--heat-0`, иначе «завтра» стало бы неотличимо от «отдыхал».
  */
  const tail = '<span class="future"></span>'.repeat(columns * 7 - days.length);

  // Месяц подписываем только там, где он начинается, — иначе подписи сольются.
  let previousMonth = -1;
  const months = Array.from({ length: columns }, (_, column) => {
    const day = days[column * 7];
    if (!day) return '<span></span>';

    const month = new Date(day.date).getMonth();
    if (month === previousMonth) return '<span></span>';

    previousMonth = month;
    return `<span>${MONTHS[month]}</span>`;
  }).join('');

  const cells = days.map((day) => {
    const caption = day.sets
      ? `${shortDate(day.date)}: ${plural(day.sets, 'подход', 'подхода', 'подходов')}`
      : `${shortDate(day.date)} — без тренировки`;
    const today = day.date === activity.today;

    // Кнопки, а не span с title: title на телефоне не показывается никак, и цифры
    // за квадратиками были доступны только мыши. В порядке Tab — одна клетка
    // (сегодня), дальше стрелки: сто с лишним остановок на Tab никому не нужны.
    return `<button type="button" data-l="${level(day.sets)}"${today ? ' class="today"' : ''}
                    tabindex="${today ? 0 : -1}" aria-label="${escape(caption)}"
                    data-caption="${escape(caption)}"></button>`;
  }).join('');

  return `
    <div class="section-title">Активность</div>
    <p class="subtitle">
      ${plural(activity.active_days, 'тренировка', 'тренировки', 'тренировок')}
      за ${plural(activity.weeks, 'неделю', 'недели', 'недель')}
    </p>

    <div class="heat-months" aria-hidden="true">${months}</div>
    <div class="heat-grid" role="group" aria-label="Календарь тренировок">${cells}${tail}</div>

    <div class="heat-foot">
      <span class="heat-readout" id="heat-readout" aria-live="polite">Нажмите на день</span>
      <span class="heat-legend" aria-hidden="true">
        меньше
        <i data-l="0"></i><i data-l="1"></i><i data-l="2"></i><i data-l="3"></i><i data-l="4"></i>
        больше
      </span>
    </div>
  `;
}

/**
 * Клетка календаря по тапу называет свой день строкой под сеткой — на месте
 * легенды-подсказки, без всплывающего окна: оно закрывало бы соседние клетки
 * и просило бы ещё один тап, чтобы его убрать.
 */
function wireHeatmap() {
  const grid = q('.heat-grid');
  const readout = q('#heat-readout');
  if (!grid || !readout) return;

  const cells = [...grid.querySelectorAll('button')];
  const pick = (cell) => {
    cells.forEach((c) => c.classList.toggle('picked', c === cell));
    readout.textContent = cell.dataset.caption;
  };

  grid.addEventListener('click', (e) => {
    const cell = e.target.closest('button');
    if (cell) { haptic('light'); pick(cell); }
  });

  // Стрелки: вверх-вниз — день, влево-вправо — неделя (сетка идёт по колонкам).
  grid.addEventListener('keydown', (e) => {
    const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[e.key];
    const index = cells.indexOf(document.activeElement);
    if (!step || index < 0) return;
    const next = cells[index + step];
    if (!next) return;
    e.preventDefault();
    cells[index].tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
    pick(next);
  });
}

/** Три числа в ряд: они и есть содержимое профиля, поэтому набраны как цифры. */
function stat(value, label) {
  return `
    <div class="stat">
      <div class="v">${value}</div>
      <div class="k">${label}</div>
    </div>
  `;
}

/**
 * Подход в истории — в той же единице, в какой его записывали.
 *
 * Ноль повторений бывает только у пропущенного: схема меньше единицы не пускает.
 * Ноль веса — свой вес без пояса, и «0 кг × 12» читалось бы поломкой, а не фактом.
 * Блок хранится в килограммах, как всё остальное, но считался блоками — показать
 * его килограммами значило бы показать число, которого человек у станка не видел.
 */
function setLine(set, exercise) {
  if (!set.reps) return 'пропущен';

  if (exercise.equipment === 'stack' && exercise.step > 0) {
    const count = Math.max(0, Math.round(set.weight / exercise.step));
    return `${plural(count, 'блок', 'блока', 'блоков')} × ${set.reps}`;
  }

  return set.weight ? `${weight(set.weight)} кг × ${set.reps}` : plural(set.reps, 'раз', 'раза', 'раз');
}

/** Объём в подписи — только когда он есть: день из турника и пресса даёт ноль. */
function volumeSuffix(kg) {
  return kg > 0 ? ` · ${volume(kg)}` : '';
}

export async function historyScreen(_params, stale) {
  const { sessions } = await api.history();
  if (stale?.()) return;

  render(`
    <h1>История</h1>

    ${sessions.length ? '' : '<div class="empty">Тренировок пока не было</div>'}

    ${sessions.map((session) => `
      <button class="list-item" data-session="${session.id}">
        <span class="grow">
          <span class="title">${escape(formatDate(session.date))}</span><br>
          <span class="sub">
            ${plural(session.exercises, 'упражнение', 'упражнения', 'упражнений')} ·
            ${plural(session.sets, 'подход', 'подхода', 'подходов')}${volumeSuffix(session.volume)}
          </span>
        </span>
        <span class="chev">›</span>
      </button>
    `).join('')}
  `);

  onAction('[data-session]', (node) => go(`/history/${node.dataset.session}`));
}

export async function sessionScreen({ id }, stale) {
  const data = await api.historyDetail(id);
  if (stale?.()) return;

  render(`
    <h1>${escape(formatDate(data.session.date))}</h1>
    <p class="subtitle">
      ${plural(data.session.sets, 'подход', 'подхода', 'подходов')}${volumeSuffix(data.session.volume)}
    </p>

    ${data.exercises.map((exercise) => `
      <div class="section-title">${escape(exercise.name)}</div>
      ${exercise.sets.map((set, i) => `
        <div class="set-chip">
          <span class="n">Подход ${i + 1}</span>
          <span class="v">${setLine(set, exercise)}</span>
        </div>
      `).join('')}
    `).join('')}
  `);
}

export async function recordsScreen(_params, stale) {
  const { records } = await api.stats();
  if (stale?.()) return;

  render(`
    <h1>Рекорды</h1>

    ${records.length ? '' : `
      <div class="empty">
        <p>Рекордов пока нет.</p>
        <p class="hint">Проведите первую тренировку.</p>
      </div>
    `}

    ${records.map((record) => `
      <button class="list-item" data-exercise="${record.exercise_id}">
        <span class="grow">
          <span class="title">${escape(record.name)}</span><br>
          <span class="sub">лучший подход: ${volume(record.max_volume)} объёма</span>
        </span>
        <span class="lead num">${weight(record.max_weight)} кг</span>
      </button>
    `).join('')}
  `);

  onAction('[data-exercise]', (node) => go(`/progress/${node.dataset.exercise}`));
}

export async function progressScreen({ id }, stale) {
  const data = await api.exerciseProgress(Number(id));
  if (stale?.()) return;
  const points = data.points;
  const dates = points.map((p) => p.date);
  chartData.clear();

  render(`
    <h1>${escape(data.name)}</h1>
    <p class="subtitle">
      ${plural(points.length, 'тренировка', 'тренировки', 'тренировок')} с этим упражнением
    </p>

    ${points.length < 2 ? `
      <div class="empty">
        <p>Для графика нужно хотя бы две тренировки.</p>
      </div>
    ` : `
      <div class="section-title">Рабочий вес, кг</div>
      ${lineChart(points.map((p) => p.max_weight), dates, false, (v) => `${weight(v)} кг`)}

      <div class="section-title">Объём за тренировку, кг</div>
      ${lineChart(points.map((p) => p.volume), dates, true, volume)}
    `}

    <div class="section-title">По тренировкам</div>
    ${points.slice().reverse().map((point) => `
      <div class="set-chip">
        <span class="n">${escape(formatDate(point.date))}</span>
        <span class="v">${weight(point.max_weight)} кг · ${volume(point.volume)}</span>
      </div>
    `).join('')}
  `);

  wireCharts();
}

/**
 * Линейный график на голом SVG.
 *
 * Библиотеку тянуть незачем: точек десятки, а внешние скрипты в Mini App — это ещё
 * и лишняя загрузка на телефоне в зале, где интернет обычно так себе.
 *
 * Пропорции не растягиваем: раньше стоял preserveAspectRatio="none", и на широком
 * экране вместе с картинкой растягивались подписи и толщина линии. Теперь высота
 * считается от ширины, а SVG остаётся собой.
 */
/*
  Подписи значений хранятся при графике: обработчик берёт их отсюда, а не
  пересчитывает форматирование, — у веса и объёма оно разное.
*/
let chartSeq = 0;
const chartData = new Map();

function lineChart(values, dates, alt = false, format = String) {
  const W = 320;
  const H = 170;
  const LEFT = 30;
  const RIGHT = 10;
  const TOP = 14;
  const BOTTOM = 28;

  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;

  const x = (i) => LEFT + (i * (W - LEFT - RIGHT)) / Math.max(1, values.length - 1);
  const y = (v) => TOP + (1 - (v - min) / span) * (H - TOP - BOTTOM);

  const line = values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${line} L${x(values.length - 1).toFixed(1)},${H - BOTTOM} L${LEFT},${H - BOTTOM} Z`;

  const dots = values
    .map((v, i) => `<circle class="dot" cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="3"></circle>`)
    .join('');

  const id = `chart-${++chartSeq}`;
  chartData.set(id, {
    labels: values.map((v, i) => `${shortDate(dates[i])}: ${format(v)}`),
    xs: values.map((_, i) => x(i)),
    ys: values.map((v) => y(v)),
    W, TOP, bottom: H - BOTTOM,
  });

  return `
    <div class="chart-box" data-chart="${id}">
    <div class="chart-readout" aria-live="polite">${escape(`${shortDate(dates[dates.length - 1])}: ${format(values[values.length - 1])}`)}</div>
    <svg class="chart${alt ? ' alt' : ''}" data-swipe="off" viewBox="0 0 ${W} ${H}"
         role="img" aria-label="График: от ${escape(format(min))} до ${escape(format(max))}, последнее — ${escape(format(values[values.length - 1]))}">
      <line class="grid" x1="${LEFT}" y1="${TOP}" x2="${W - RIGHT}" y2="${TOP}"></line>
      <line class="grid" x1="${LEFT}" y1="${H - BOTTOM}" x2="${W - RIGHT}" y2="${H - BOTTOM}"></line>

      <path class="area" d="${area}"></path>
      <path class="line" d="${line}"></path>
      ${dots}

      <text class="label" x="0" y="${TOP + 3}">${Math.round(max)}</text>
      <text class="label" x="0" y="${H - BOTTOM + 3}">${Math.round(min)}</text>

      <text class="label" x="${LEFT}" y="${H - 8}">${escape(shortDate(dates[0]))}</text>
      <text class="label" x="${W - RIGHT}" y="${H - 8}" text-anchor="end">
        ${escape(shortDate(dates[dates.length - 1]))}
      </text>

      <g class="marker" visibility="hidden">
        <line class="cursor" y1="${TOP}" y2="${H - BOTTOM}"></line>
        <circle class="pin" r="5"></circle>
      </g>
    </svg>
    </div>
  `;
}

/**
 * Палец по графику — подпись точки над ним. Раньше значения было видно только
 * на краях оси: какой вес был в середине периода, узнать было неоткуда.
 */
function wireCharts() {
  document.querySelectorAll('.chart-box').forEach((box) => {
    const data = chartData.get(box.dataset.chart);
    if (!data || !box.isConnected) return;
    const svg = box.querySelector('svg');
    const marker = svg.querySelector('.marker');
    const cursor = marker.querySelector('.cursor');
    const pin = marker.querySelector('.pin');
    const readout = box.querySelector('.chart-readout');

    const show = (clientX) => {
      const rect = svg.getBoundingClientRect();
      const sx = ((clientX - rect.left) / rect.width) * data.W;
      let best = 0;
      data.xs.forEach((px, i) => { if (Math.abs(px - sx) < Math.abs(data.xs[best] - sx)) best = i; });
      cursor.setAttribute('x1', data.xs[best]);
      cursor.setAttribute('x2', data.xs[best]);
      pin.setAttribute('cx', data.xs[best]);
      pin.setAttribute('cy', data.ys[best]);
      marker.setAttribute('visibility', 'visible');
      readout.textContent = data.labels[best];
    };

    svg.addEventListener('pointerdown', (e) => { show(e.clientX); svg.setPointerCapture(e.pointerId); });
    svg.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'mouse' || svg.hasPointerCapture(e.pointerId)) show(e.clientX);
    });
  });
}
