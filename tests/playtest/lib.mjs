// Shared playtest harness (copied from the browser play): boot(persona, viewport, touch)
// returns { press(x,y), key(name), shot(label), sleep(seconds), done() }.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const args = process.argv.slice(2);
const dir = resolve('.');
// Shared playtest harness: `export default await boot(persona, viewport)`.
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const waitMs = Number(opt('--wait', '8000'));

function findPlaywright() {
  const roots = [dir, resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.glb': 'model/gltf-binary', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  // The platform's clock (platform.serverTime / serverNow), as the game host answers it.
  if (path === 'api/v1/time') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverTime: Date.now(), serverTimeIso: new Date().toISOString() })); return; }
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

export async function boot(persona, viewport = { width: 1440, height: 900 }, touch = false) {
// own launch: headed on Xvfb with Mesa llvmpipe WebGL2 (screenshots of software WebGPU come out white)
const { spawn } = await import('node:child_process');
const xvfb = spawn('Xvfb', [':99', '-screen', '0', '1600x1000x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 2000));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/chromium', headless: false, env: { ...process.env, DISPLAY: ':99' },
  args: ['--no-sandbox','--disable-dev-shm-usage','--use-gl=angle','--use-angle=gl','--ignore-gpu-blocklist','--autoplay-policy=no-user-gesture-required', ...JSON.parse(process.env.CHROME_EXTRA_ARGS || '[]')] });
const shots = `out/playtest/${persona}`;
mkdirSync(shots, { recursive: true });
const ctx = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch });
const page = await ctx.newPage();
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) console.log('console', m.type(), m.text().slice(0, 200)); });
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(url);
const sleep = (s) => page.waitForTimeout(s * 1000);
let n = 0;
const shot = async (label = '') => {
  const name = String(n++).padStart(2, '0') + (label ? '-' + label : '') + '.png';
  try { await page.screenshot({ path: `${shots}/${name}`, timeout: 120000 }); console.log('shot', name, Math.round((Date.now() - t0) / 1000) + 's'); }
  catch (e) { console.log('shot failed', name, e.message.slice(0, 80)); }
};
const t0 = Date.now();
// A press long enough for a slow software-rendered frame to see it, then time to settle.
const press = async (x, y, settle = 8) => {
  if (touch) {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await sleep(0.8);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else { await page.mouse.move(x, y); await sleep(0.3); await page.mouse.down(); await sleep(0.8); await page.mouse.up(); }
  await sleep(settle);
};
const key = async (k, settle = 3) => { await page.keyboard.down(k); await sleep(0.6); await page.keyboard.up(k); await sleep(settle); };
await sleep(75); // boot
const done = async () => { await browser.close(); xvfb.kill(); server.close(); };
return { page, press, key, shot, sleep, done };
}
