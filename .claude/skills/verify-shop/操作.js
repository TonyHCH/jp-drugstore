/* 由 run.mjs 經 ego-browser 執行；CFG 由 run.mjs 放在最前。每項寫入 results，單項出錯不會中斷其餘檢查。 */
const results = [];
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.05;
async function check(group, name, fn) {
  try { const [ok, detail] = await fn(); results.push({ group, name, ok: Boolean(ok), detail: String(detail) }); }
  catch (e) { results.push({ group, name, ok: false, detail: `操作中斷：${String(e.message || e).split('\n')[0].slice(0, 200)}` }); }
}
const post = (p, b) => fetch(CFG.db + p, { method: 'POST', body: b }).then((r) => r.json());
const sql = async (q) => (await post('/__test/sql', q)).r;
const json = async (q) => JSON.parse(await sql(`select coalesce(json_agg(t), '[]') from (${q}) t;`));
const fault = (o) => post('/__test/fault', JSON.stringify(o));
const rest = (p, o) => fetch(`${CFG.db}/rest/v1/${p}`, o).then(async (r) => ({ status: r.status, data: await r.json() }));
const orders = () => json('select * from orders order by created_at');

const task = await createTaskSpace(CFG.space);
const page = task.page('p1');
await page.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await page.cdp('Page.enable');
await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
  const E = window.__errs = []; window.__lcp = 0; window.__cls = 0;
  addEventListener('error', (e) => E.push(String(e.message || (e.target && e.target.src) || 'error')), true);
  addEventListener('unhandledrejection', (e) => E.push('rejection: ' + e.reason));
  const ce = console.error; console.error = (...a) => { E.push('console: ' + a.join(' ').slice(0, 200)); ce(...a); };
  new PerformanceObserver((l) => { for (const x of l.getEntries()) window.__lcp = x.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
  new PerformanceObserver((l) => { for (const x of l.getEntries()) if (!x.hadRecentInput) window.__cls += x.value; }).observe({ type: 'layout-shift', buffered: true });
})();` });
const errs = [], external = new Set();
async function harvest() {
  const r = await page.evaluate(() => ({ e: window.__errs || [], u: performance.getEntriesByType('resource').map((x) => x.name) }));
  errs.push(...r.e);
  for (const u of r.u) if (/^https?:/.test(u) && new URL(u).hostname !== 'localhost') external.add(u);
}
const go = async (p) => { if ((await page.url()).startsWith(CFG.base)) await harvest(); await page.goto(CFG.base + p); };
const text = (s) => page.evaluate((q) => document.querySelector(q)?.innerText || '', s);
const until = (f, a) => page.waitForFunction(f, a, { timeout: 6000 });
/* 以畫面文字按鈕；找不到或已停用就報錯，不會靜靜略過 */
const press = (label, within = 'body') => page.evaluate(([l, w]) => {
  const b = [...document.querySelectorAll(`${w} button, ${w} a.btn`)].find((x) => x.getAttribute('aria-label') === l || x.innerText.trim() === l);
  if (!b) throw new Error(`找不到按鈕「${l}」`);
  if (b.disabled) throw new Error(`按鈕「${l}」已停用`);
  b.click();
}, [label, within]);
/* 截圖只作紀錄，逾時不影響合格與否 */
const missed = [];
const shot = (n) => page.screenshot({ path: `${CFG.out}/${n}.png` }).catch(() => missed.push(n));
const cart = () => page.evaluate(() => JSON.parse(localStorage.getItem('cart_v1') || '{}'));
const setCart = async (c) => { await page.evaluate((v) => localStorage.setItem('cart_v1', JSON.stringify(v)), c); await go('/'); await until(() => document.querySelector('.count')); };
const openCart = async () => { await page.click('header.top button.btn.primary'); await until(() => document.querySelector('.sheet')); };
const total = () => page.evaluate(() => Number((document.querySelector('.sum .tot span:last-child')?.innerText || '').replace(/[^\d.]/g, '')));
const fill = async (n = '驗收測試', p = '90000000') => { await page.fill('#o-name', n); await page.fill('#o-phone', p); };
const finished = () => until(() => /預訂單已送出/.test(document.querySelector('.sheet')?.innerText || '') || document.querySelector('.sheet .err'));
/* 提示要整段在畫面內才算客人看得到 */
const errSeen = () => page.evaluate(() => { const r = document.querySelector('.sheet .err')?.getBoundingClientRect(); return Boolean(r && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight); });
const overflow = () => page.evaluate(() => Math.max(document.documentElement.scrollWidth - innerWidth, ...[...document.querySelectorAll('.sheet')].map((s) => s.scrollWidth - s.clientWidth), 0));

/* ---------- 一、速度：模擬 4G（下載 9Mbps、延遲 60ms）、無快取 ---------- */
await page.cdp('Network.enable');
await page.cdp('Network.setCacheDisabled', { cacheDisabled: true });
await page.cdp('Network.emulateNetworkConditions', { offline: false, latency: 60, downloadThroughput: 9e6 / 8, uploadThroughput: 4e6 / 8 });
for (const [n, p] of [['首頁', '/'], ['產品頁', '/p/eg-hadalabo']]) {
  await check('速度', `${n}主要內容 2 秒內顯示（三次取中位數）`, async () => {
    const t = [];
    for (let i = 0; i < 3; i++) { await go(p); await until(() => window.__lcp > 0); await page.waitForTimeout(400); t.push(await page.evaluate(() => window.__lcp)); }
    t.sort((a, b) => a - b);
    const kb = await page.evaluate(() => { const o = { 全部: 0, 樣式: 0, 字型: 0 }; for (const r of performance.getEntriesByType('resource')) { const k = r.transferSize / 1024; o.全部 += k; if (/\.css/.test(r.name)) o.樣式 += k; if (/\.woff/.test(r.name)) o.字型 += k; } return o; });
    return [t[1] <= 2000, `${(t[1] / 1000).toFixed(2)} 秒；下載 ${Math.round(kb.全部)}KB，其中字型 ${Math.round(kb.字型)}KB、樣式 ${Math.round(kb.樣式)}KB`];
  });
  await check('版面', `${n}載入時跳動 0.1 以下`, async () => { const c = await page.evaluate(() => window.__cls); return [c <= 0.1, c.toFixed(3)]; });
}
await page.cdp('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
await page.cdp('Network.setCacheDisabled', { cacheDisabled: false });

/* ---------- 二、瀏覽 ---------- */
await go('/'); await shot('1-首頁');
await check('瀏覽', '首頁產品數目與資料庫一致', async () => {
  const n = await page.evaluate(() => document.querySelectorAll('.grid .card').length), db = (await json('select id from products')).length;
  return [n === db && n > 0, `畫面 ${n}、資料庫 ${db}`];
});
await check('瀏覽', '搜尋「DHC」只出現相關產品', async () => {
  await page.fill('#q', 'DHC'); await until(() => document.querySelectorAll('.grid .card').length === 1);
  const t = await text('.grid'); await page.fill('#q', ''); await until(() => document.querySelectorAll('.grid .card').length > 1);
  return [/DHC/.test(t), '1 件'];
});
await check('瀏覽', '分類篩選「護膚」數目正確', async () => {
  await press('護膚', 'nav.chips'); const db = (await json("select id from products where category = '護膚'")).length;
  await until((n) => document.querySelectorAll('.grid .card').length === n, db); await press('全部', 'nav.chips'); return [true, `${db} 件`];
});

/* ---------- 三、正常落單 ---------- */
await check('落單', '由產品卡加入 2 件及 1 件特價貨', async () => {
  await page.evaluate(() => document.querySelector('.grid .card[href="/p/eg-hadalabo"]').click());
  await until(() => document.querySelector('.sheet .qty')); await shot('2-產品頁');
  await press('增加', '.sheet'); await press('加入預訂清單', '.sheet');
  await go('/p/eg-biore'); await until(() => document.querySelector('.sheet .qty')); await press('加入預訂清單', '.sheet');
  const c = await cart(); return [c['eg-hadalabo'] === 2 && c['eg-biore'] === 1, JSON.stringify(c)];
});
await check('落單', '重新整理後預訂清單仍在', async () => { await go('/'); await until(() => document.querySelector('.count')?.innerText === '3'); return [true, '3 件']; });
await check('落單', '未達最低消費時優惠碼有提示', async () => {
  await openCart(); await page.fill('.promo input', 'WELCOME10'); await press('套用', '.promo');
  await until(() => /需滿/.test(document.querySelector('.sheet').innerText)); return [await total() === 324, `合計 ${await total()}（應為 324）`];
});
await check('落單', '達到門檻後折扣及運費自動更新', async () => {
  await press('增加', '.citem'); await until(() => /392/.test(document.querySelector('.sum').innerText) && document.querySelector('.disc'));
  const t = await total(); await shot('3-預訂清單'); return [near(t, 383), `合計 ${t}（392 減 39 加運費 30，應為 383）`];
});
await check('落單', '送出後資料庫只有 1 張訂單，金額與畫面一致', async () => {
  const seen = await total(); await fill(); await press('送出預訂單', '.sheet'); await finished(); await shot('4-完成');
  const o = await orders(), t = await page.evaluate(() => document.querySelector('.sheet')?.innerText + document.querySelector('textarea.out')?.value);
  return [o.length === 1 && near(o[0].total, seen) && t.includes(o[0].code), `${o.length} 張，畫面 ${seen}、資料庫 ${o[0]?.total}`];
});
await check('落單', '完成後清單清空', async () => { const c = await cart(); return [!Object.keys(c).length, JSON.stringify(c)]; });
await check('落單', 'WhatsApp 連結帶有訂單內容（不會按下）', async () => {
  const h = await page.evaluate(() => document.querySelector('.sheet a[href^="https://wa.me/"]')?.href || ''); return [/85290000000/.test(h) && /JD\d{6}/.test(decodeURIComponent(h)), h.slice(0, 40)];
});

/* ---------- 四、試弄壞 ---------- */
const count = async () => (await orders()).length;
await check('弄壞', '送出時連按兩次只得 1 張訂單', async () => {
  const n = await count(); await setCart({ 'eg-dhc': 1 }); await openCart(); await fill(); await fault({ delay: 600 });
  await page.evaluate(async () => { const b = document.querySelector('.sheet form.f button[type=submit]'); b.click(); await new Promise((r) => setTimeout(r, 60)); b.click(); });
  await finished(); await fault({ delay: 0 }); const m = await count(); return [m - n === 1, `新增 ${m - n} 張`];
});
await check('弄壞', '竄改清單數量至 9999 仍受每單上限限制', async () => {
  await setCart({ 'eg-canmake': 9999 }); await openCart(); const t = await total(); return [near(t, 88 * 3 + 30), `合計 ${t}（上限 3 件，應為 294）`];
});
await check('弄壞', '竄改價錢送往伺服器會被重新計價', async () => {
  const r = await rest('rpc/place_order', { method: 'POST', body: JSON.stringify({ p_items: [{ id: 'eg-curel', qty: 1, price: 1 }], p_name: 'x', p_phone: '1', p_pickup: '', p_note: '', p_promo: '' }) });
  return [near(r.data.subtotal, 158), `小計 ${r.data.subtotal}（應為 158）`];
});
await check('弄壞', '負數及零件數不能落單', async () => {
  const n = await count(); const st = [];
  for (const q of [-5, 0]) st.push((await rest('rpc/place_order', { method: 'POST', body: JSON.stringify({ p_items: [{ id: 'eg-curel', qty: q }], p_name: 'x', p_phone: '1', p_pickup: '', p_note: '', p_promo: '' }) })).status);
  return [await count() === n && st.every((s) => s === 400), `回應 ${st.join('、')}，沒有新訂單`];
});
await check('弄壞', '售罄產品不能加入清單', async () => {
  await go('/p/eg-kracie'); await until(() => document.querySelector('.sheet')); const t = await text('.sheet'); return [!t.includes('加入預訂清單') && t.includes('查詢補貨'), '只顯示查詢補貨'];
});
await check('弄壞', '無效及過期優惠碼有清楚提示', async () => {
  await setCart({ 'eg-dhc': 1 }); await openCart(); const seen = [];
  for (const [c, w] of [['NOPE', '優惠碼無效'], ['OLD5', '優惠碼已過期']]) { await page.fill('.promo input', c); await press('套用', '.promo'); await until((x) => document.querySelector('.sheet').innerText.includes(x), w); seen.push(w); }
  return [true, seen.join('、')];
});
await check('弄壞', '稱呼只填空格會被拒絕並提示', async () => {
  const n = await count(); await setCart({ 'eg-dhc': 1 }); await openCart(); await fill('   ', '   '); await press('送出預訂單', '.sheet'); await finished();
  const e = await text('.sheet .err'); return [await count() === n && /請填寫/.test(e), e || '沒有提示'];
});
await check('弄壞', '電話亂填文字會被攔截', async () => {
  const n = await count(); await setCart({ 'eg-dhc': 1 }); await openCart(); await fill('驗收測試', 'abc'); await press('送出預訂單', '.sheet'); await page.waitForTimeout(1200);
  const m = await count(), e = await text('.sheet .err'), seen = await errSeen(); return [m === n && /電話/.test(e) && seen, m === n ? `已攔截，提示「${e}」${seen ? '' : '（但不在畫面內）'}` : '電話「abc」照樣成功落單，店主會聯絡不到客人'];
});
await check('弄壞', '正常電話寫法不會被誤擋（香港、區號、全形、海外）', async () => {
  const tried = ['9000 0000', '+852 9000-0000', '９０００００００', '+44 20 7946 0958'], failed = [];
  for (const t of tried) {
    const n = await count(); await setCart({ 'eg-dhc': 1 }); await openCart(); await fill('驗收測試', t); await press('送出預訂單', '.sheet'); await finished();
    if (await count() !== n + 1) failed.push(t);
  }
  return [!failed.length, failed.length ? `被誤擋：${failed.join('、')}` : `${tried.length} 種寫法都可落單`];
});
await check('弄壞', '資料庫中斷時有中文提示，清單不會遺失', async () => {
  const n = await count(); await setCart({ 'eg-dhc': 2 }); await openCart(); await fill(); await fault({ down: true }); await press('送出預訂單', '.sheet');
  try { await finished(); } finally { await fault({ down: false }); }
  const e = await text('.sheet .err'), c = await cart(), seen = await errSeen(); await shot('5-中斷提示');
  return [c['eg-dhc'] === 2 && await count() === n && /[\u4e00-\u9fff]/.test(e) && !/fetch|Error/i.test(e) && seen, `清單保留 ${c['eg-dhc'] || 0} 件，提示「${e}」${seen ? '' : '（但不在畫面內）'}`];
});
await check('弄壞', '最後幾件被人搶先時，會明確告訴客人件數減少', async () => {
  await setCart({ 'eg-canmake': 3 }); await openCart(); await fill(); await sql("update products set sold = limit_qty - 1 where id = 'eg-canmake';");
  await press('送出預訂單', '.sheet'); await finished(); await shot('6-件數減少');
  const o = (await orders()).at(-1), q = o.items[0].qty, t = (await text('.sheet')).replace(/【[\s\S]*/, '');
  return [q === 1 && /減少|不足|只餘|調整/.test(t), `想要 3 件，實際記錄 ${q} 件；${/減少|不足|只餘|調整/.test(t) ? '有提示' : '畫面只說「預訂單已送出」，沒有提示'}`];
});
await check('弄壞', '限量貨不會超賣', async () => { const [p] = await json("select sold, limit_qty from products where id = 'eg-canmake'"); return [p.sold <= p.limit_qty, `已訂 ${p.sold}／限量 ${p.limit_qty}`]; });
await check('弄壞', '不存在的產品網址回應 404', async () => { const r = await fetch(`${CFG.base}/p/not-exist`); return [r.status === 404, `HTTP ${r.status}`]; });

/* ---------- 五、私隱及整體 ---------- */
await check('私隱', '訪客讀不到訂單、優惠碼、成本及管理員名單', async () => {
  const n = {}; for (const t of ['orders', 'promos', 'costs', 'config', 'admins']) { const r = await rest(t); n[t] = Array.isArray(r.data) ? r.data.length : 0; }
  return [Object.values(n).every((x) => x === 0) && await count() > 0, `可讀筆數 ${JSON.stringify(n)}`];
});
await check('版面', '390px 及 320px 闊度橫向溢出 0px', async () => {
  const w = [];
  for (const width of [390, 320]) {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 2, mobile: true });
    await setCart({ 'eg-dhc': 1 }); w.push(await overflow()); await openCart(); w.push(await overflow());
    await go('/p/eg-hadalabo'); await until(() => document.querySelector('.sheet')); w.push(await overflow());
  }
  return [w.every((x) => x <= 0), `最多溢出 ${Math.max(...w)}px`];
});
await harvest();
await check('整體', '頁面錯誤 0 個（不計刻意中斷資料庫及刻意拒絕）', async () => {
  const e = errs.filter((x) => !/Failed to fetch|Load failed/.test(x)); return [!e.length, e.length ? `${e.length} 個：${e[0]}` : '0 個'];
});
await check('整體', '外連請求 0 個（證明沒有碰正式網站）', async () => [!external.size, external.size ? [...external].slice(0, 3).join('、') : '0 個']);
if (missed.length) console.log('未能截圖：' + missed.join('、'));
console.log('RESULT ' + JSON.stringify(results));
