#!/usr/bin/env node
/* 網店實際操作驗收：臨時資料庫 + 正式建置版 + 手機尺寸瀏覽器。
   永不連接正式 Supabase：網址寫死為 localhost，複製時不帶 .env*，瀏覽器內任何外連都算不合格。
   用法：node .claude/skills/verify-shop/run.mjs [--out 資料夾]   合格 exit 0，不合格 exit 1，環境出錯 exit 2 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as tcp } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const outArg = process.argv.indexOf('--out');
const TMP = mkdtempSync(join(tmpdir(), 'vs-'));
const OUT = outArg > 0 ? resolve(process.argv[outArg + 1]) : mkdtempSync(join(tmpdir(), 'verify-shop-結果-'));
mkdirSync(OUT, { recursive: true });
const PG = ['/opt/homebrew/opt/postgresql@14/bin', '/opt/homebrew/bin', '/usr/local/bin'].find((d) => existsSync(join(d, 'initdb')));
const EGO = [join(homedir(), '.local/bin/ego-browser')].find(existsSync);
const SPACE = `verify-shop-${process.pid}`;
const env = { PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH}`, HOME: homedir(), LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', TMPDIR: tmpdir() };
const log = (s) => console.error(`[驗收] ${s}`);

let app = null, shim = null, pgUp = false, egoUsed = false;
const fault = { down: false, delay: 0 };

function run(cmd, args, opt = {}) {
  return new Promise((ok, bad) => {
    const c = execFile(cmd, args, { env, maxBuffer: 1 << 26, ...opt }, (e, so, se) => (e ? bad(Object.assign(e, { so, se })) : ok(opt.both ? `${so}\n${se}` : so)));
    if (opt.input != null) c.stdin.end(opt.input);
  });
}
const freePort = () => new Promise((ok) => { const s = tcp().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

/* 以指定角色執行 SQL；參數用 psql 變數傳入，不拼接字串 */
async function sql(text, vars = {}, role = '') {
  const args = ['-h', TMP, '-U', 'postgres', '-d', 'postgres', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse'];
  for (const [k, v] of Object.entries(vars)) args.push('-v', `${k}=${v ?? ''}`);
  return (await run(join(PG, 'psql'), args, { input: (role ? `set role ${role};\n` : '') + text })).trim();
}

const TABLES = { products: 'created_at desc', features: 'sort_order', settings: 'id', orders: 'code', promos: 'code', costs: 'product_id', config: 'id', admins: 'email' };
const RPC = {
  place_order: ["select place_order(:'p_items'::jsonb, :'p_name', :'p_phone', :'p_pickup', :'p_note', :'p_promo');", ['p_items', 'p_name', 'p_phone', 'p_pickup', 'p_note', 'p_promo']],
  check_promo: ["select check_promo(:'p_code', :'p_subtotal'::numeric);", ['p_code', 'p_subtotal']],
};
const body = (req) => new Promise((ok) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => ok(s)); });

/* 模仿網店用到的那一小部分 Supabase REST：全部以 anon 角色執行，權限規則照樣生效 */
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const send = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof v === 'string' ? v : JSON.stringify(v)); };
  if (url.pathname === '/__test/sql') return send(200, JSON.stringify({ r: await sql(await body(req)) }));
  if (url.pathname === '/__test/fault') { Object.assign(fault, JSON.parse(await body(req))); return send(200, fault); }
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', '*, authorization, apikey, content-type, x-client-info, accept-profile, content-profile, prefer');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const payload = await body(req);
  if (fault.delay) await new Promise((r) => setTimeout(r, fault.delay));
  if (fault.down) return req.socket.destroy();
  const [, , , a, b] = url.pathname.split('/');
  try {
    if (a === 'rpc' && RPC[b] && req.method === 'POST') {
      const p = JSON.parse(payload || '{}');
      const vars = Object.fromEntries(RPC[b][1].map((k) => [k, typeof p[k] === 'object' && p[k] ? JSON.stringify(p[k]) : String(p[k] ?? '')]));
      return send(200, await sql(RPC[b][0], vars, 'anon'));
    }
    if (TABLES[a] && !b && req.method === 'GET')
      return send(200, await sql(`select coalesce(json_agg(t), '[]') from (select * from ${a} order by ${TABLES[a]}) t;`, {}, 'anon'));
    return send(404, { message: `替身未支援 ${req.method} ${url.pathname}` });
  } catch (e) {
    return send(400, { code: 'P0001', message: String(e.se || e.message).split('\n')[0].replace(/^.*?ERROR:\s*/, '') });
  }
}

async function cleanup() {
  if (egoUsed) await run(EGO, ['nodejs'], { input: `const t = (await listTaskSpaces()).find((s) => s.name === ${JSON.stringify(SPACE)}); if (t && t.ownership !== 'user') { const k = await useTaskSpace(${JSON.stringify(SPACE)}); await k.finish({ keep: [] }); }`, timeout: 30000 }).catch((e) => log(`瀏覽器空間未能清理：${e.message.slice(0, 200)}`));
  if (app) { app.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 300)); }
  shim?.closeAllConnections?.(); shim?.close();
  if (pgUp) try { execFileSync(join(PG, 'pg_ctl'), ['-D', join(TMP, 'db'), '-m', 'immediate', 'stop'], { env, stdio: 'ignore' }); } catch { log('臨時資料庫未能正常關閉'); }
  rmSync(TMP, { recursive: true, force: true });
}

async function main() {
  if (!PG) throw new Error('找不到 PostgreSQL（initdb）');
  if (!EGO) throw new Error('找不到 ego-browser');
  if (!existsSync(join(REPO, 'node_modules/next'))) throw new Error('未安裝 node_modules');

  log('起臨時資料庫，載入網店自己的 schema.sql');
  await run(join(PG, 'initdb'), ['-D', join(TMP, 'db'), '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-sync']);
  execFileSync(join(PG, 'pg_ctl'), ['-D', join(TMP, 'db'), '-w', '-l', join(OUT, '資料庫.log'), '-o', `-k ${TMP} -c listen_addresses='' -c fsync=off`, 'start'], { env, stdio: 'ignore' });
  pgUp = true;
  for (const f of [join(HERE, 'supabase替身.sql'), join(REPO, 'supabase/schema.sql'), join(REPO, 'supabase/seed.sql'), join(HERE, '測試資料.sql')])
    await sql(readFileSync(f, 'utf8'));

  const dbPort = await freePort(), port = await freePort();
  shim = createServer((q, r) => handle(q, r).catch((e) => { r.writeHead(500); r.end(String(e)); })).listen(dbPort, '127.0.0.1');
  const appEnv = { ...env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', NEXT_PUBLIC_SUPABASE_URL: `http://localhost:${dbPort}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'local-test' };

  log('複製目前程式（包括未提交改動，不包括 .env）並建置正式版');
  const work = join(TMP, 'app');
  const files = (await run('git', ['-c', 'core.quotepath=false', 'ls-files', '-co', '--exclude-standard', '-z'], { cwd: REPO })).split('\0')
    .filter((f) => f && !/(^|\/)\.env/.test(f) && !f.startsWith('.claude/') && existsSync(join(REPO, f)));
  for (const f of files) cpSync(join(REPO, f), join(work, f));
  await run('cp', ['-Rc', join(REPO, 'node_modules'), join(work, 'node_modules')]);
  await run('node', ['node_modules/next/dist/bin/next', 'build'], { cwd: work, env: appEnv }).catch((e) => { throw new Error('建置失敗：\n' + (e.so + e.se).slice(-3000)); });

  app = spawn('node', ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], { cwd: work, env: appEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let appLog = ''; app.stdout.on('data', (d) => { appLog += d; }); app.stderr.on('data', (d) => { appLog += d; });
  const base = `http://localhost:${port}`;
  for (let i = 0; ; i++) {
    if (await fetch(base).then((r) => r.ok, () => false)) break;
    if (i > 100) throw new Error('網店未能啟動：\n' + appLog.slice(-2000));
    await new Promise((r) => setTimeout(r, 200));
  }

  log('用手機尺寸實際操作');
  egoUsed = true;
  const cfg = { base, db: `http://localhost:${dbPort}`, out: OUT, space: SPACE };
  const out = await run(EGO, ['nodejs'], { input: `const CFG = ${JSON.stringify(cfg)};\n` + readFileSync(join(HERE, '操作.js'), 'utf8'), timeout: 240000, both: true })
    .catch((e) => { throw new Error('瀏覽器操作中斷：\n' + ((e.so || '') + (e.se || '') + e.message).slice(-3000)); });
  const line = out.split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) throw new Error('瀏覽器沒有交出結果：\n' + out.slice(-3000));
  const results = JSON.parse(line.slice(7));
  writeFileSync(join(OUT, '網店.log'), appLog);

  const bad = results.filter((r) => !r.ok);
  const text = [`# 網店驗收結果`, '', `合格 ${results.length - bad.length}／${results.length}`, '',
    ...results.map((r) => `- ${r.ok ? '合格' : '不合格'}｜${r.group}｜${r.name}｜${r.detail}`)].join('\n') + '\n';
  writeFileSync(join(OUT, '驗收結果.md'), text);
  console.log(text + `\n截圖及紀錄：${OUT}`);
  return bad.length ? 1 : 0;
}

for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => cleanup().finally(() => process.exit(130)));
let code = 2;
try { code = await main(); } catch (e) { console.error(`驗收未能完成（不代表網店不合格）：${e.message}\n${(e.se || '').slice(-1500)}`); }
await cleanup();
process.exit(code);
