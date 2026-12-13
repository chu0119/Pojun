// Screenshot acceptance for the console shell (v0.4.136).
const { chromium } = require('C:/Users/chu01/AppData/Roaming/npm/node_modules/@playwright/cli/node_modules/playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, 'out');
const PORT = 18790;
const PAGES = [
  ['/dashboard', 'dashboard'],
  ['/function/tasks', 'tasks'],
  ['/function/findings', 'findings'],
  ['/function/traffic', 'traffic'],
  ['/system/c2', 'c2'],
  ['/system/settings', 'settings'],
  ['/system/llm', 'llm'],
  ['/system/logs', 'logs'],
];

const MIME = {
  '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.json': 'application/json', '.txt': 'text/plain', '.woff2': 'font/woff2',
};

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p.endsWith('/')) p += 'index.html';
  let file = path.join(OUT, p);
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (fs.existsSync(file + '.html')) file = file + '.html';
    else if (fs.existsSync(path.join(file, 'index.html'))) file = path.join(file, 'index.html');
    else file = path.join(OUT, '404.html');
  }
  const ext = path.extname(file);
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  fs.createReadStream(file).pipe(res);
});

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  console.log('static server on', PORT);
  const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  const results = [];
  for (const [w, h] of [[1440, 900], [1024, 768]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      window.localStorage.setItem('pojun_token', 'mock-token-for-shots');
    });
    for (const [route, name] of PAGES) {
      const errors = [];
      const onErr = (e) => errors.push(String(e));
      page.on('pageerror', onErr);
      await page.goto('http://127.0.0.1:' + PORT + route, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(700);
      const shot = 'C:/Users/chu01/AppData/Local/Temp/s0port/shots/' + name + '-' + w + '.png';
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      await page.screenshot({ path: shot, fullPage: false });
      const audit = await page.evaluate(() => {
        const rail = document.querySelectorAll('.c-rail, [class*="c-rail"], aside');
        const statusbar = !!document.querySelector('[role="status"]');
        const overflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
        const topbar = !!document.querySelector('.c-topbar');
        return { railCount: rail.length, statusbar: statusbar, overflowX: overflowX, topbar: topbar };
      });
      results.push({ w: w, route: route, audit: audit, jserr: errors.length });
      console.log(w + 'x' + h + ' ' + route + ': rail=' + audit.railCount + ' statusbar=' + audit.statusbar + ' topbar=' + audit.topbar + ' overflowX=' + audit.overflowX + ' jserr=' + errors.length);
      if (errors.length) console.log('   js errors:', errors.slice(0, 2).join(' | ').slice(0, 200));
      page.off('pageerror', onErr);
    }
    await ctx.close();
  }
  await browser.close();
  server.close();
  const bad = results.filter((r) => r.audit.overflowX || r.jserr > 0);
  console.log(bad.length ? 'FAIL: ' + bad.length + ' page-views with overflow/js errors' : 'ALL PAGE-VIEWS CLEAN');
  process.exit(bad.length ? 1 : 0);
})();
