// Torrent support tab (this fork). Talks to the service only through window.api.torrents.
const $ = (id) => document.getElementById(id);
const api = window.api;
const GB = 1024 ** 3;

const num = (n, d = 0) => n.toLocaleString('ru-RU', { maximumFractionDigits: d });
function size(b) {
  if (!b || b < 1) return '0 Б';
  const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), u.length - 1);
  const v = b / 1024 ** i;
  return `${num(v, i > 1 && v < 100 ? 1 : 0)} ${u[i]}`;
}
const speed = (b) => `${size(b)}/с`;
function plural(n, one, few, many) {
  const a = n % 100, b = n % 10;
  return a > 10 && a < 15 ? many : b === 1 ? one : b > 1 && b < 5 ? few : many;
}
const dayName = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });

const LEVELS = [[0, 'Росток'], [GB, 'Помощник'], [10 * GB, 'Хранитель'], [50 * GB, 'Защитник'], [250 * GB, 'Маяк'], [1024 * GB, 'Легенда архива']];
const ICON = {
  pause: '<path d="M8 5v14M16 5v14"/>', play: '<path d="M7 4.5v15l12-7.5z"/>', top: '<path d="M12 20V8M6 13l6-6 6 6M5 3.5h14"/>',
  save: '<path d="M12 4v11M7 11l5 5 5-5M4 20h16"/>', x: '<path d="M6 6l12 12M18 6L6 18"/>',
  alert: '<path d="M12 3.5L2.5 20h19zM12 10v4.5M12 17.4v.1"/>', low: '<path d="M4 20v-4M10 20v-8"/>', good: '<path d="M4 20v-4M10 20v-8M16 20V8M21 20V4"/>', unknown: '<circle cx="12" cy="12" r="8.5"/><path d="M12 8v4.5l3 2"/>',
};
const icon = (n) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[n]}</svg>`;

let state = null;
let filter = 'all';
const rows = new Map();

function toast(msg, bad) {
  const t = $('toast');
  t.textContent = msg; t.className = 'toast' + (bad ? ' erro' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('oculto'), bad ? 7000 : 3500);
}
async function run(cmd, arg, button) {
  if (button) button.disabled = true;
  try {
    const r = await api.torrents(cmd, arg);
    if (!r.ok) { toast(r.error, true); return null; }
    return r.data === undefined ? true : r.data;
  } finally { if (button) button.disabled = false; }
}
const text = (el, v) => { if (el.textContent !== v) el.textContent = v; };

// ---------- state strip ----------
const WHY = {
  user: ['Поддержка на паузе', 'Нажмите «Возобновить», когда будете готовы.'],
  drive: ['Ждём диск Tele2Drive', 'Подключите диск на вкладке Drive, и работа продолжится сама.'],
  winfsp: ['Нужен WinFsp', 'Без него диск принимает только файлы до 50 МБ. Установите его на вкладке Drive.'],
  cache: ['Включён кэш на диске', 'Чтобы раздачи не занимали место на компьютере, выберите Options › Direct upload.'],
  offline: ['Нет интернета', 'Продолжим сами, как только сеть появится.'],
  checking: ['Проверяем тип сети', 'Пока не ясно, лимитная ли она, трафик не тратим.'],
};
function renderStatus(s) {
  const box = $('torEstado');
  let kind = 'ok';
  let title = 'Помогаем прямо сейчас';
  let detail = '';
  if (s.reason === 'metered') {
    kind = 'alerta'; title = 'Лимитная сеть: всё остановлено';
    detail = `${s.net.name ? `«${s.net.name}» отмечена` : 'Эта сеть отмечена'} как лимитная. Трафик не тратится, работа продолжится сама в обычной сети.`;
  } else if (s.reason) {
    [title, detail] = WHY[s.reason] || ['Остановлено', ''];
    kind = s.reason === 'user' || s.reason === 'checking' ? '' : 'alerta';
  } else {
    const loading = s.items.filter((i) => i.status === 'downloading').length;
    const seeding = s.items.filter(SHOW.seeding).length;
    const queue = s.items.filter(SHOW.queue).length;
    const waiting = s.items.filter((i) => i.status === 'waiting').length;
    detail = s.items.length
      ? `Раздаём: ${seeding} · загружаем: ${loading}${queue ? ` · в очереди: ${queue}${waiting ? ` (без источников: ${waiting})` : ''}` : ''} · скорость загрузки ${speed(s.totals.down)}${s.allowed ? ' · лимитная сеть разрешена до её смены' : ''}`
      : 'Добавьте первую раздачу, которой нужна помощь.';
  }
  box.className = 'tor-estado ' + kind;
  text($('torEstadoTitulo'), title);
  text($('torEstadoTexto'), detail);
  $('torRede').classList.toggle('oculto', s.reason !== 'metered');
  $('torConfiar').classList.toggle('oculto', !s.net.name);
  const p = $('torPause');
  const paused = s.settings.paused;
  if (p.dataset.p !== String(paused)) {
    p.dataset.p = String(paused);
    p.innerHTML = paused ? `${icon('play')}Возобновить` : `${icon('pause')}Остановить всё`;
  }
}

// ---------- contribution ----------
function renderContribution(s) {
  const t = s.totals;
  let i = LEVELS.length - 1;
  while (i > 0 && t.uploaded < LEVELS[i][0]) i--;
  const next = LEVELS[i + 1];
  const part = next ? (t.uploaded - LEVELS[i][0]) / (next[0] - LEVELS[i][0]) : 1;
  text($('torDado'), size(t.uploaded));
  $('torAnel').setAttribute('stroke-dasharray', `${(Math.max(0, Math.min(1, part)) * 100).toFixed(1)} 100`);
  $('torAnel').style.opacity = part > 0.002 ? 1 : 0; // the round cap would draw a dot at zero
  text($('torNivel'), LEVELS[i][1]);
  text($('torProximo'), next ? `До уровня «${next[1]}» осталось ${size(next[0] - t.uploaded)}` : 'Высший уровень. Спасибо!');
  text($('torDesde'), `Считаем с ${dayName(t.since)}`);

  const key = s.days.map((d) => d.up).join();
  const bars = $('torBarras');
  if (bars.dataset.k !== key || !bars.children.length) {
    bars.dataset.k = key;
    const max = Math.max(...s.days.map((d) => d.up), 1);
    if (bars.children.length !== s.days.length) bars.replaceChildren(...s.days.map(() => { const d = document.createElement('div'); d.className = 'tor-barra'; d.tabIndex = 0; d.append(document.createElement('i'), document.createElement('span')); return d; }));
    s.days.forEach((d, k) => {
      const el = bars.children[k];
      const label = `${dayName(d.day)}: ${size(d.up)}`;
      el.setAttribute('aria-label', label);
      el.children[0].style.height = d.up ? `${Math.max(3, (100 * d.up) / max)}%` : '0';
      text(el.children[1], label);
    });
    $('torTabela').replaceChildren(...[...s.days].reverse().map((d) => { const r = document.createElement('tr'); for (const v of [dayName(d.day), size(d.up)]) { const c = document.createElement('td'); c.textContent = v; r.append(c); } return r; }));
    text($('torSemana'), `всего ${size(s.days.reduce((a, d) => a + d.up, 0))}`);
  }

  text($('torSalvas'), num(t.complete));
  text($('torSalvasTxt'), `из ${num(t.count)} ${plural(t.count, 'раздачи', 'раздач', 'раздач')} сохранено`);
  text($('torRaras'), num(t.rare));
  text($('torVolume'), size(t.stored));
  text($('torVolumeTxt'), `в Telegram из ${size(t.bytes)}`);
  text($('torVel'), speed(t.up));
  text($('torVelTxt'), `отдача сейчас · участников: ${num(t.peers)}`);
}

// ---------- list ----------
const STATUS = { downloading: 'Загружается', checking: 'Проверяем копию', seeding: 'Раздаётся', sharing: 'В очереди, отдаёт готовые части', ready: 'Сохранена', queued: 'В очереди', waiting: 'Ждём источники', paused: 'Пауза', error: 'Не получилось' };
const SHOW = {
  all: () => true,
  active: (i) => i.status === 'downloading' || i.status === 'checking',
  seeding: (i) => i.status === 'seeding' || i.status === 'sharing',
  queue: (i) => ['queued', 'sharing', 'waiting'].includes(i.status),
  rare: (i) => i.seeds !== null && i.seeds <= 2,
  stopped: (i) => i.status === 'paused' || i.status === 'error',
};
const EMPTY = { all: 'Список пуст. Нажмите «Добавить раздачи» и вставьте magnet-ссылки.', active: 'Сейчас ничего не загружается.', seeding: 'Сейчас ничего не раздаётся.', queue: 'Очередь пуста.', rare: 'Раздач под угрозой в списке нет.', stopped: 'Остановленных раздач нет.' };

function makeRow(hash) {
  const el = document.createElement('div');
  el.className = 'tor-item';
  el.innerHTML = `<div class="tor-saude"><i></i><span><b></b><small></small></span></div>
    <div><div class="tor-nome"></div><div class="barra"><i></i></div><div class="tor-meta"><span class="st"></span><span class="sz"></span><span class="sp"></span><span class="up"></span></div></div>
    <div class="tor-acoes"><button data-a="top" title="Загрузить первой" aria-label="Загрузить первой">${icon('top')}</button><button data-a="save" title="Сохранить файлы на компьютер" aria-label="Сохранить файлы на компьютер">${icon('save')}</button><button data-a="pause"></button><button data-a="x" title="Убрать из списка (копия в Telegram останется)" aria-label="Убрать из списка">${icon('x')}</button></div>`;
  el.dataset.hash = hash;
  const q = (s) => el.querySelector(s);
  return { el, health: q('.tor-saude'), healthIcon: q('.tor-saude i'), seeds: q('.tor-saude b'), healthTxt: q('.tor-saude small'), name: q('.tor-nome'), bar: q('.barra i'), st: q('.st'), sz: q('.sz'), sp: q('.sp'), up: q('.up'), top: q('[data-a=top]'), save: q('[data-a=save]'), pause: q('[data-a=pause]') };
}

function health(i) {
  if (i.seeds === null) return ['', 'unknown', '—', 'не проверено'];
  const n = `${i.seeds} ${plural(i.seeds, 'сид', 'сида', 'сидов')}`;
  if (i.seeds <= 2) return ['critica', 'alert', n, 'под угрозой'];
  if (i.seeds <= 5) return ['baixa', 'low', n, 'мало'];
  return ['boa', 'good', n, 'в порядке'];
}

function renderList(s) {
  const q = $('torBusca').value.trim().toLowerCase();
  const seen = new Set();
  let shown = 0;
  let prev = null;
  const list = $('torLista');
  for (const i of s.items) {
    seen.add(i.hash);
    let r = rows.get(i.hash);
    if (!r) { r = makeRow(i.hash); rows.set(i.hash, r); }
    const visible = SHOW[filter](i) && (!q || i.name.toLowerCase().includes(q));
    if (!visible) { r.el.remove(); continue; }
    shown++;
    const place = prev ? prev.nextSibling : list.firstChild;
    if (place !== r.el) list.insertBefore(r.el, place);
    prev = r.el;
    const [cls, ic, n, word] = health(i);
    if (r.health.dataset.i !== ic) { r.health.dataset.i = ic; r.health.className = 'tor-saude ' + cls; r.healthIcon.innerHTML = icon(ic); }
    text(r.seeds, n); text(r.healthTxt, word);
    text(r.name, i.name); r.name.title = i.name;
    const pct = i.bytes ? Math.min(100, (100 * i.stored) / i.bytes) : 0;
    r.bar.style.width = `${i.complete ? 100 : pct}%`;
    r.st.className = 'st ' + i.status;
    text(r.st, i.error && i.status !== 'sharing' ? i.error : i.status === 'downloading' && !i.peers ? 'Ищем источники' : STATUS[i.status] || '');
    text(r.sz, i.complete ? size(i.bytes) : i.bytes ? `${size(i.stored)} из ${size(i.bytes)} · ${num(pct, 1)}%` : 'размер пока неизвестен');
    text(r.sp, i.down > 1 && !i.complete ? `↓ ${speed(i.down)} · источников: ${i.peers}` : i.up > 1 ? `↑ ${speed(i.up)}` : '');
    text(r.up, i.uploaded ? `отдано ${size(i.uploaded)}` : '');
    r.top.classList.toggle('oculto', i.complete);
    r.save.classList.toggle('oculto', !i.complete);
    const paused = i.status === 'paused';
    if (r.pause.dataset.p !== String(paused)) {
      r.pause.dataset.p = String(paused);
      r.pause.innerHTML = icon(paused ? 'play' : 'pause');
      r.pause.title = paused ? 'Продолжить' : 'Приостановить';
      r.pause.setAttribute('aria-label', r.pause.title);
    }
  }
  for (const [h, r] of rows) if (!seen.has(h)) { r.el.remove(); rows.delete(h); }
  $('torVazio').classList.toggle('oculto', shown > 0);
  text($('torVazio'), q ? 'Ничего не нашлось.' : EMPTY[filter]);
}

function render(s) {
  if (!s) return;
  state = s;
  if ($('telaTorrents').classList.contains('oculto')) return;
  renderStatus(s);
  renderContribution(s);
  renderList(s);
  for (const [id, k] of [['torParalelo', 'parallel'], ['torUp', 'uploadKB'], ['torDown', 'downloadKB']]) if (document.activeElement !== $(id)) $(id).value = String(s.settings[k]);
  $('torLimitada').checked = s.settings.meteredStop;
  const nets = s.settings.trusted || [];
  const box = $('torRedes');
  box.classList.toggle('oculto', !nets.length);
  if (box.dataset.k !== nets.join('\n')) {
    box.dataset.k = nets.join('\n');
    box.replaceChildren(box.firstElementChild, ...nets.map((n) => { const b = document.createElement('button'); b.dataset.n = n; b.title = 'Убрать из исключений'; b.innerHTML = `<span></span>${icon('x')}`; b.firstChild.textContent = n; return b; }));
  }
}
api.aoTorrents(render);
document.querySelector('.nav[data-tela=torrents]').addEventListener('click', async () => {
  const r = await api.torrents('state');
  if (r.ok) render(r.data);
});

// ---------- actions ----------
$('torPause').onclick = () => state && run('set', { paused: !state.settings.paused }, $('torPause'));
$('torPermitir').onclick = async () => { if (await run('allowMetered', null, $('torPermitir'))) toast('Продолжаем в этой сети. Разрешение действует до её смены.'); };
$('torConfiar').onclick = async () => { const { name } = state.net; if (await run('trustNetwork', { name, trusted: true }, $('torConfiar'))) toast(`«${name}» добавлена в исключения.`); };
$('torRedes').onclick = (e) => { const b = e.target.closest('button'); if (b) run('trustNetwork', { name: b.dataset.n, trusted: false }, b); };
$('torLimitada').onchange = (e) => run('set', { meteredStop: e.target.checked });
$('torParalelo').onchange = (e) => { run('set', { parallel: Number(e.target.value) }); e.target.blur(); };
$('torUp').onchange = (e) => { run('set', { uploadKB: Number(e.target.value) }); e.target.blur(); };
$('torDown').onchange = (e) => { run('set', { downloadKB: Number(e.target.value) }); e.target.blur(); };
$('torBusca').oninput = () => state && renderList(state);
$('torFiltros').onclick = (e) => {
  const b = e.target.closest('[data-f]');
  if (!b) return;
  filter = b.dataset.f;
  for (const x of $('torFiltros').children) x.classList.toggle('ativo', x === b);
  if (state) renderList(state);
};
$('torLista').onclick = async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const { hash } = b.closest('.tor-item').dataset;
  const item = state.items.find((i) => i.hash === hash);
  if (!item) return;
  if (b.dataset.a === 'pause') await run('pauseItem', { hash, paused: item.status !== 'paused' }, b);
  if (b.dataset.a === 'top' && await run('top', { hash }, b)) toast('Раздача поставлена первой в очереди.');
  if (b.dataset.a === 'save') {
    toast('Файлы собираются из Telegram и проверяются. Это может занять время.');
    const r = await run('restore', { hash }, b);
    if (r && r.files) toast(`Сохранено файлов: ${r.files} (${r.name})`); else if (r) $('toast').classList.add('oculto');
  }
  if (b.dataset.a === 'x') {
    if (!b.classList.contains('confirma')) { // the second click confirms
      b.classList.add('confirma'); b.textContent = 'Убрать?';
      setTimeout(() => { b.classList.remove('confirma'); b.innerHTML = icon('x'); }, 3000);
      return;
    }
    if (await run('remove', { hash }, b)) toast('Убрано из списка. Копия в Telegram осталась.');
  }
};

// ---------- adding ----------
const dialog = $('torDialogo');
let files = [];
let previewId = 0;
let ready = 0;
const input = () => ({ text: $('torTexto').value, files });

async function preview() {
  const id = ++previewId;
  const out = $('torResumo');
  if (!$('torTexto').value.trim() && !files.length) { ready = 0; out.textContent = ''; updateConfirm(); return; }
  const r = await api.torrents('preview', input());
  if (id !== previewId) return; // something newer was typed meanwhile
  out.replaceChildren();
  if (!r.ok) { ready = 0; out.textContent = r.error; updateConfirm(); return; }
  const { items, bad, repeated } = r.data;
  ready = items.length;
  const known = items.reduce((a, i) => a + (i.sizeGB || 0), 0);
  const b = document.createElement('b');
  b.textContent = `Новых: ${ready}`;
  out.append(b, `${known ? ` (от ${num(known, 1)} ГБ)` : ''}${repeated ? ` · уже есть: ${repeated}` : ''}`);
  if (bad.length) { const w = document.createElement('span'); w.className = 'ruim'; w.textContent = ` · не распознано: ${bad.length}`; w.title = bad.join('\n'); out.append(w); }
  updateConfirm();
}
function updateConfirm() {
  $('torConfirmar').disabled = !ready;
  $('torConfirmar').textContent = ready ? `Добавить ${ready} ${plural(ready, 'раздачу', 'раздачи', 'раздач')}` : 'Добавить';
}
async function takeFiles(list) {
  for (const f of list) {
    if (!/\.(torrent|txt)$/i.test(f.name) || f.size > 20 * 1024 * 1024) { toast(`${f.name}: нужен файл .torrent или .txt`, true); continue; }
    if (!files.some((x) => x.name === f.name && x.data.length === f.size)) files.push({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) });
  }
  $('torArquivos').replaceChildren(...files.map((f) => { const s = document.createElement('span'); s.textContent = f.name; return s; }));
  preview();
}
function openDialog() {
  files = []; ready = 0; previewId++;
  $('torTexto').value = ''; $('torArquivos').replaceChildren(); $('torResumo').textContent = '';
  updateConfirm();
  if (!dialog.open) dialog.showModal();
  $('torTexto').focus();
}
$('torAdd').onclick = openDialog;
$('torCancelar').onclick = () => dialog.close();
$('torEscolher').onclick = () => $('torArquivo').click();
$('torArquivo').onchange = async (e) => { await takeFiles([...e.target.files]); e.target.value = ''; };
let wait = 0;
$('torTexto').oninput = () => { clearTimeout(wait); wait = setTimeout(preview, 250); };
$('torConfirmar').onclick = async () => {
  const r = await run('add', input(), $('torConfirmar'));
  if (!r) return;
  dialog.close();
  toast(`Добавлено: ${r.added}${r.repeated ? `, уже были: ${r.repeated}` : ''}${r.bad.length ? `, не распознано: ${r.bad.length}` : ''}`);
};

// Files can be dropped anywhere on the tab.
const tab = $('telaTorrents');
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); if (tab.contains(e.target)) $('torSolta').classList.add('sobre'); } });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('torSolta').classList.remove('sobre'); });
document.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  $('torSolta').classList.remove('sobre');
  if (tab.classList.contains('oculto')) return;
  const list = [...e.dataTransfer.files];
  if (!dialog.open) openDialog();
  await takeFiles(list);
});
