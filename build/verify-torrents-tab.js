// Loads the real renderer with sample data and checks the torrent support tab.
// Run: electron build/verify-torrents-tab.js [folder for screenshots]
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { app, BrowserWindow } = require('electron');

const out = process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : null;
app.disableHardwareAcceleration();
app.setPath('userData', path.join(app.getPath('temp'), 't2d-verify-torrents'));
const GB = 1024 ** 3;
const NAMES = ['wikipedia_ru_computer_maxi_2026-10.zim', 'frwiki-20251101-pages-articles-multistream.xml.bz2', 'Public MediaWiki Collection', 'wikibooks_ru_all_maxi_2026-09.zim', 'gutenberg_and_a_very_long_name_that_must_not_break_the_row_layout_even_when_the_window_is_small_2026.zim', 'wikivoyage_ru_all_maxi_2026-08.zim', 'stackoverflow.com-Posts.7z', '<img src=x onerror=alert(1)>'];
const ST = ['downloading', 'downloading', 'checking', 'seeding', 'seeding', 'paused', 'error', 'queued'];
const SEEDS = [12, 1, 4, 2, 31, null, 0, 6];
function sample(over = {}) {
  const items = NAMES.map((name, i) => {
    const complete = ST[i] === 'seeding';
    const bytes = i === 7 ? 0 : (i + 1) * 0.83 * GB;
    return { hash: String(i).padStart(40, '0'), name, bytes, stored: complete ? bytes : bytes * 0.37, complete, status: ST[i], error: ST[i] === 'error' ? 'Нет источников: не удалось получить описание раздачи' : '', seeds: SEEDS[i], leech: 1, peers: i, up: complete ? 340000 : 0, down: i < 2 ? 900000 * i : 0, uploaded: complete ? 0.6 * GB * i : 0 };
  });
  const days = [...Array(14)].map((_, k) => { const d = new Date(Date.now() - (13 - k) * 864e5); return { day: d.toISOString().slice(0, 10), up: [0, 0, .2, .5, .1, 0, .9, 1.4, .7, .3, 1.1, 1.9, .8, .4][k] * GB }; });
  return { running: true, reason: null, net: { state: 'free', name: 'Home' }, allowed: false, settings: { paused: false, meteredStop: true, trusted: ['Fibra & <b>'], parallel: 3, uploadKB: 0, downloadKB: 0 }, items, days,
    totals: { uploaded: 14.2 * GB, downloaded: 30 * GB, since: days[2].day, stored: 21.4 * GB, bytes: 198 * GB, complete: 2, count: 8, up: 680000, down: 900000, peers: 28, rare: 1 }, ...over };
}

app.whenReady().then(async () => {
  const w = new BrowserWindow({ width: 1080, height: 1500, show: false, webPreferences: { preload: path.join(__dirname, 'stub-preload.js'), contextIsolation: true, sandbox: false } });
  const problems = [];
  w.webContents.on('console-message', (e) => { const m = e.message || ''; if (/error|refused|violat/i.test(m) || e.level === 'error') problems.push(m); });
  const js = (c) => w.webContents.executeJavaScript(c);
  const shot = async (n) => { if (!out) return; await new Promise((r) => setTimeout(r, 400)); await w.webContents.capturePage(); w.webContents.invalidate(); await new Promise((r) => setTimeout(r, 400)); fs.writeFileSync(path.join(out, n + '.png'), (await w.webContents.capturePage()).toPNG()); };
  try {
    await w.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
    await js(`import('./app.js').then(({ render }) => { render({ status: 'montado', mounted: { letter: 'T', mode: 'rclone' }, hasApi: true, variante: 'public', user: { name: 'Tester' }, sync: { pastas: [] }, stats: { bytes: 0, files: 0, dirs: 0 }, freeLetters: ['U'], letter: 'T', winfsp: true, activity: [], log: [] }); })`);
    problems.length = 0; // the original page has one blocked inline style of its own
    await js(`document.querySelector('.nav[data-tela=torrents]').click()`);
    const show = (s) => js(`window.api.__torrents(${JSON.stringify(s)})`);
    const text = (id) => js(`document.getElementById('${id}').textContent`);
    const count = () => js(`document.querySelectorAll('.tor-item').length`);
    await show(sample());
    assert.equal(await count(), 8);
    assert.equal(await js(`document.querySelectorAll('.tor-nome img').length`), 0, 'names must be plain text');
    assert.equal(await text('torNivel'), 'Хранитель');
    assert.equal(await js(`document.documentElement.scrollWidth <= innerWidth`), true, 'no sideways scrolling');
    await shot('tab');
    assert.equal(await js(`document.querySelector('#torFiltros .ativo').dataset.f`), 'all');
    await js(`document.querySelector('#torFiltros [data-f=stopped]').click()`); assert.equal(await count(), 2);
    await js(`document.querySelector('#torFiltros [data-f=rare]').click()`); assert.equal(await count(), 3);
    await js(`document.querySelector('#torFiltros [data-f=all]').click()`);
    // pause everything, then the second click on the cross removes
    await js(`window.api.__limparChamadas(); document.getElementById('torPause').click(); const b = document.querySelector('.tor-item [data-a=x]'); b.click(); b.click();`);
    await new Promise((r) => setTimeout(r, 200));
    const calls = (await js(`window.api.__chamadas()`)).filter((c) => c.canal === 'torrents').map((c) => c.args);
    assert.deepEqual(calls, [['set', { paused: true }], ['remove', { hash: '0'.repeat(40) }]]);
    // hundreds of rows must stay quick
    const many = sample(); many.items = [...Array(500)].map((_, i) => ({ ...many.items[i % 8], hash: 'f' + String(i).padStart(39, '0'), status: ['seeding', 'sharing', 'waiting', 'queued'][i % 4] }));
    await show(many);
    const ms = await js(`(() => { const s = ${JSON.stringify(many)}; const t = performance.now(); for (let i = 0; i < 10; i++) { s.items.forEach((x) => { x.up = 1000 * i + 5; }); window.api.__torrents(s); } document.body.offsetHeight; return (performance.now() - t) / 10; })()`);
    assert.equal(await count(), 500);
    console.log('500 rows:', ms.toFixed(0), 'ms per update');
    assert.ok(ms < 200);
    // metered network
    const m = sample({ running: false, reason: 'metered', net: { state: 'metered', name: 'Wi-Fi' } });
    m.items.forEach((i) => { i.up = i.down = 0; if (i.status === 'downloading' || i.status === 'checking') i.status = 'queued'; if (i.status === 'seeding') i.status = 'ready'; });
    m.totals.up = m.totals.down = m.totals.peers = 0;
    await show(m);
    assert.match(await text('torEstadoTitulo'), /Лимитная/);
    assert.equal(await js(`document.getElementById('torRede').classList.contains('oculto')`), false);
    assert.equal(await js(`document.querySelector('#torRedes button').textContent`), 'Fibra & <b>');
    // the add dialog
    await js(`window.api.__setResposta('torrents:preview', { ok: true, data: { items: [{ sizeGB: 1.2 }, {}, {}], bad: ['x'], repeated: 2 } }); document.getElementById('torAdd').click(); const t = document.getElementById('torTexto'); t.value = 'magnet:?xt=urn:btih:${'a'.repeat(40)}'; t.dispatchEvent(new Event('input'));`);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await text('torConfirmar'), 'Добавить 3 раздачи');
    await shot('dialog');
    await js(`document.getElementById('torCancelar').click()`);
    w.setContentSize(700, 1500);
    await shot('narrow');
    assert.equal(await js(`document.documentElement.scrollWidth <= innerWidth`), true, 'no sideways scrolling in a small window');
    assert.deepEqual(problems, []);
    console.log('OK: torrent tab');
    app.exit(0);
  } catch (e) { console.error('FAIL', e, problems); app.exit(1); }
});
