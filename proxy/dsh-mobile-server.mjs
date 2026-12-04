#!/usr/bin/env node
/**
 * dsh-mobile-server.mjs —— 手机访问 DeepSeek Harness
 *
 * 两种模式（DSH_MOBILE_MODE）：
 *   attach（默认）  反代到「桌面版正在跑的 host」，手机和电脑共用同一个 host。
 *                   => 同一个会话不会再被两个进程抢。
 *   spawn           自己起一个 dsh web 实例（旧行为，会话与桌面版互斥）。
 *
 * attach 模式不碰你的任何配置、不重启 Electron：
 *   - 从 ~/.dsh/.credentials.yaml 取 browser-session secret，自签一个 cookie；
 *   - 把 Host/Origin 统一改写成 127.0.0.1:<桌面端口>，满足后端的 loopback 围栏；
 *   - 之后手机上的每个请求都以「本机浏览器」身份发给桌面 host。
 *
 * 用法：node dsh-mobile-server.mjs
 * 环境变量：DSH_MOBILE_PORT(8080) DSH_DESKTOP_PORT(自动发现) DSH_MOBILE_MODE
 *          DSH_MOBILE_PROFILE(web) DSH_MOBILE_CWD DSH_MOBILE_HOST DSH_MOBILE_LOG
 */
import http from 'node:http'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, createHmac } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'

const MODE = process.env.DSH_MOBILE_MODE || 'attach'
const PROFILE = process.env.DSH_MOBILE_PROFILE || 'web'
const FRONT_PORT = Number(process.env.DSH_MOBILE_PORT || 8080)
const BACK_PORT_SPAWN = Number(process.env.DSH_MOBILE_BACKEND_PORT || 8787)
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DSH_BIN =
  process.env.DSH_BIN ||
  'C:\\Users\\Administrator\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'
const WORK_DIR =
  process.env.DSH_MOBILE_CWD ||
  'C:\\Users\\Administrator\\Documents\\deepseek-harness\\default-workspace'

function log(...a) {
  console.log(new Date().toLocaleTimeString('zh-CN', { hour12: false }), ...a)
}

function pickLanIp() {
  if (process.env.DSH_MOBILE_HOST) return process.env.DSH_MOBILE_HOST
  const cands = []
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue
      let score = 1
      if (a.address.startsWith('192.168.')) score = 3
      else if (a.address.startsWith('10.')) score = 2
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score = 2
      if (/wi-?fi|wlan|无线|以太网|ethernet/i.test(name)) score += 1
      cands.push({ address: a.address, score })
    }
  }
  cands.sort((x, y) => y.score - x.score)
  return cands.length ? cands[0].address : '127.0.0.1'
}

const LAN_IP = pickLanIp()
const FRONT_AUTHORITY = LAN_IP + ':' + FRONT_PORT

/* ─────────────── attach 模式：找到桌面 host + 自签 cookie ─────────────── */

function desktopHostPid() {
  try {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" | Where-Object { $_.CommandLine -like '*dsh-desktop-host*' } | Select-Object -First 1 -ExpandProperty ProcessId",
      ],
      { encoding: 'utf8', windowsHide: true },
    ).trim()
    return out ? Number(out) : 0
  } catch {
    return 0
  }
}

function listeningPortOf(pid) {
  try {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "Get-NetTCPConnection -State Listen -OwningProcess " + pid + " | Select-Object -First 1 -ExpandProperty LocalPort",
      ],
      { encoding: 'utf8', windowsHide: true },
    ).trim()
    return out ? Number(out) : 0
  } catch {
    return 0
  }
}

function probeDesktopPort() {
  if (process.env.DSH_DESKTOP_PORT) return Number(process.env.DSH_DESKTOP_PORT)
  const pid = desktopHostPid()
  if (!pid) return 0
  const port = listeningPortOf(pid)
  return port || 0
}

function readSessionSecret() {
  const file = path.join(DSH_HOME, '.credentials.yaml')
  const yaml = fs.readFileSync(file, 'utf8')
  const at = yaml.indexOf('client-connection/browser-session')
  if (at < 0) throw new Error('credentials 里找不到 client-connection/browser-session 记录')
  const m = yaml.slice(at).match(/secret:\s*([A-Za-z0-9_-]+)/)
  if (!m) throw new Error('browser-session 记录里没有 secret')
  return m[1]
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

function cookieFor(authority, secretB64, days = 30) {
  const secret = Buffer.from(secretB64, 'base64url')
  const now = Date.now()
  const payload = {
    version: 1,
    authority,
    issuedAt: now,
    expiresAt: now + days * 86400000,
  }
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'))
  const sig = createHmac('sha256', secret).update(body).digest()
  const name = 'dsh-auth-' + b64url(createHash('sha256').update(String(authority).replace(/:[0-9]+$/u, '')).digest())
  return name + '=v1.' + body + '.' + b64url(sig)
}

/* ─────────────────────────── 转发核心 ─────────────────────────── */

let BACK_PORT = 0
let BACK_ORIGIN = ''        // 后端眼中的 authority
let FORCED_COOKIE = ''
let spawnChild = null
let launchToken = null

function rewriteHeaders(req) {
  const headers = { ...req.headers }
  headers.host = BACK_ORIGIN
  if (headers.origin) headers.origin = 'http://' + BACK_ORIGIN
  if (headers.referer) {
    try {
      const u = new URL(headers.referer)
      headers.referer = 'http://' + BACK_ORIGIN + u.pathname + u.search
    } catch {
      delete headers.referer
    }
  }
  if (FORCED_COOKIE) headers.cookie = FORCED_COOKIE
  delete headers['accept-encoding']
  return headers
}


const DOM_PROBE = `<style id="dsh-mobile-style">
  html,body{height:100%!important;overflow:hidden!important;overscroll-behavior:none!important;-webkit-overflow-scrolling:auto}
  body{padding-bottom:0!important;position:fixed!important;inset:0!important;width:100%!important}
  #root,#app,[data-dsh-root]{height:100%!important}
  /* 移动端适配钩子：原生 composer 已被打上 data-dsh-composer="1"，改样式从这里下手 */
  /* 原生 header 整条去掉，换成自建顶栏（只留 ☰ + 标题） */
  body header{display:none!important}
  [class*="_leadingSeat"] button{display:none!important}

  #dshm-top{
    position:fixed;left:0;right:0;top:0;z-index:2147483000;
    display:flex;align-items:center;gap:6px;
    box-sizing:border-box;
    padding:26px 12px 0 12px;
    height:76px;
    background:#fff;
    border-bottom:1px solid rgba(127,127,137,.16);
    color:inherit;font-size:16px;
  }
  #dshm-menu{
    flex:0 0 auto;width:36px;height:36px;padding:0;border:0;border-radius:8px;
    background:transparent;color:inherit;font-size:19px;line-height:36px;text-align:center;
    -webkit-tap-highlight-color:transparent;
  }
  #dshm-menu:active{background:rgba(127,127,137,.18)}
  #dshm-title{
    flex:1 1 auto;min-width:0;font-weight:600;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  }
  [class*="_scrollBody"]{padding-top:76px!important}
  /* 侧边栏：让开状态栏，别被顶栏压住 */
  [class*="_sidebarCol"]{
    padding-top:26px!important;
    box-sizing:border-box!important;
  }
  /* 只缩输入框：消息区保持全宽 */
  [class*="_composerSeat"]{
    padding-left:10%!important;
    padding-right:10%!important;
    box-sizing:border-box!important;
  }
  [data-dsh-composer="1"]{
    padding-left:env(safe-area-inset-left,0px);
    padding-right:env(safe-area-inset-right,0px);
  }
</style>` + `<script>(function(){
  if (window.__DSHM_MOBILE__) return;
  window.__DSHM_MOBILE__ = true;
  var n = 0;
  function tag(){
    var el = document.querySelector('[data-composer-input="true"]');
    if (!el) return false;
    var root = el;
    for (var i = 0; i < 4 && root.parentElement; i++) root = root.parentElement;
    if (root.getAttribute('data-dsh-composer') !== '1') root.setAttribute('data-dsh-composer', '1');
    return true;
  }
  var t = setInterval(function(){ if (tag() || ++n > 40) clearInterval(t); }, 400);
  tag();

  // 会话列表入口：调原生按钮，不自绘输入框样式
  // 自建顶栏：☰ + 会话标题（仿 DeepSeek 官方手机版）
  function mountTop(){
    var host = document.querySelector('[class*="_scrollBody"]');
    if (!host) return false;
    var bar = document.getElementById('dshm-top');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'dshm-top';
      var menu = document.createElement('button');
      menu.id = 'dshm-menu';
      menu.type = 'button';
      menu.textContent = '☰';
      menu.setAttribute('aria-label', '会话列表');
      menu.addEventListener('click', function(e){
        e.preventDefault();
        var t = document.querySelector('[aria-label="打开侧边栏"]')
              || document.querySelector('[title="打开侧边栏"]')
              || document.querySelector('[class*="_leadingSeat"] button');
        if (t) t.click();
      });
      var title = document.createElement('div');
      title.id = 'dshm-title';
      bar.appendChild(menu);
      bar.appendChild(title);
      document.body.appendChild(bar);
    }
    var crumb = document.querySelector('[class*="_crumbs"]');
    var name = crumb && crumb.textContent ? crumb.textContent.trim() : '';
    if (!name) name = (document.title || '').replace(/\s*[—|-]\s*DeepSeek Harness\s*$/i, '');
    var el = document.getElementById('dshm-title');
    if (el && el.textContent !== name) el.textContent = name;
    var ns = null;
    var all = document.querySelectorAll('button');
    for (var i = 0; i < all.length; i++) {
      if ((all[i].textContent || '').indexOf('新会话') >= 0) { ns = all[i]; break; }
    }
    var open = false;
    if (ns) {
      var nr = ns.getBoundingClientRect();
      open = nr.width > 40 && nr.left > -2 && nr.left < window.innerWidth * 0.9;
    }
    bar.style.display = open ? 'none' : 'flex';

    var bcs = getComputedStyle(document.body);
    if (bcs.backgroundColor && bcs.backgroundColor !== 'rgba(0, 0, 0, 0)') bar.style.background = bcs.backgroundColor;
    if (bcs.color) bar.style.color = bcs.color;
    return true;
  }
  setInterval(mountTop, 800);
  mountTop();

  // 把 composer 的 + 换成"拍照直接进附件"
  function hijackAdd(){
    var add = document.querySelector('[aria-label="添加文件或调用指令"]');
    var input = document.querySelector('input[type="file"]');
    if (!add || !input) return false;
    if (add.getAttribute('data-dshm-hijack') === '1') return true;
    input.setAttribute('accept', 'image/*');
    input.removeAttribute('capture');

    var btn = add.cloneNode(true);
    btn.setAttribute('data-dshm-hijack', '1');
    btn.setAttribute('aria-label', '拍照');
    btn.title = '拍照';
    var svg = btn.querySelector('svg');
    if (svg) {
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.innerHTML = '<path fill="currentColor" d="M9 3.5 7.6 5.5H5.5A2.5 2.5 0 0 0 3 8v9.5A2.5 2.5 0 0 0 5.5 20h13a2.5 2.5 0 0 0 2.5-2.5V8a2.5 2.5 0 0 0-2.5-2.5h-2.1L15 3.5H9Zm3 4.75a4.75 4.75 0 1 1 0 9.5 4.75 4.75 0 0 1 0-9.5Zm0 1.9a2.85 2.85 0 1 0 0 5.7 2.85 2.85 0 0 0 0-5.7Z"/>';
    }
    btn.addEventListener('click', function(e){
      e.preventDefault();
      e.stopPropagation();
      var f = document.querySelector('input[type="file"]');
      if (f) f.click();
    }, true);

    add.parentNode.insertBefore(btn, add);
    add.style.display = 'none';
    add.setAttribute('data-dshm-hijack', '1');
    return true;
  }
  setInterval(hijackAdd, 700);

  function mountNav(){
    if (document.getElementById('dshm-nav')) return true;
    var bar = document.createElement('button');
    bar.id = 'dshm-nav';
    bar.type = 'button';
    bar.textContent = '☰';
    bar.setAttribute('aria-label', '会话列表');
    document.body.appendChild(bar);
    bar.addEventListener('click', function(){
      var b = document.querySelector('[aria-label="打开侧边栏"]')
            || document.querySelector('[title="打开侧边栏"]')
            || document.querySelector('[aria-label="Open sidebar"]');
      if (b) b.click();
    });
    return true;
  }
  function findScrollButton(){
    var c = document.querySelector('[data-dsh-composer="1"]');
    if (!c) return null;
    var ctop = c.getBoundingClientRect().top;
    var best = null, btns = document.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      var r = btns[i].getBoundingClientRect();
      if (r.width >= 22 && r.width <= 80 && r.height >= 22 && r.height <= 80
          && r.top < ctop - 2 && ctop - r.top < 220
          && r.right > window.innerWidth * 0.68) {
        if (!best || r.top > best.top) best = { top: r.top, right: r.right };
      }
    }
    return best;
  }
  function placeNav(){
    var nav = document.getElementById('dshm-nav');
    if (!nav) return;
    var vh = window.innerHeight;
    var c = document.querySelector('[data-dsh-composer="1"]');
    if (c) {
      var r = c.getBoundingClientRect();
      if (r.height > 0) {
        nav.style.right = '16px';
        nav.style.bottom = Math.round(vh - r.top + 12) + 'px';
      }
    }
  }
  window.addEventListener('resize', placeNav);
  window.addEventListener('orientationchange', placeNav);
  setInterval(placeNav, 700);
  var navTimer = setInterval(function(){ if (mountNav() || ++window.__dshmN > 40) { placeNav(); clearInterval(navTimer); } }, 500);
  window.__dshmN = 0;
  mountNav();
})();</script>`;
function proxyRequest(req, res) {
  if ((req.url || '').startsWith('/__dom')) {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      try {
        fs.writeFileSync(
          path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'dom.json'),
          b,
        )
        log('DOM probe 已保存')
      } catch (e) { log('DOM 保存失败 ' + e.message) }
      res.writeHead(204)
      res.end()
    })
    return
  }
  if (req.method === 'POST' && /session\/prompt|session\/create/.test(req.url || '')) {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      try {
        fs.writeFileSync(
          path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'prompt-sample.json'),
          Buffer.concat(chunks).toString('utf8'),
        )
      } catch {}
    })
  }
  const headers = rewriteHeaders(req)
  const up = http.request(
    { host: '127.0.0.1', port: BACK_PORT, method: req.method, path: req.url, headers },
    (upRes) => {
      if (process.env.DSH_MOBILE_LOG !== '0') {
        log(String(upRes.statusCode) + ' ' + req.method + ' ' + (req.url || '/').slice(0, 100))
      }
      const ct = String(upRes.headers['content-type'] || '')
      if (ct.includes('text/html')) {
        const chunks = []
        upRes.on('data', (c) => chunks.push(c))
        upRes.on('end', () => {
          let html = Buffer.concat(chunks).toString('utf8')
          html = html.includes('</body>') ? html.replace('</body>', DOM_PROBE + '</body>') : html + DOM_PROBE
          const buf = Buffer.from(html, 'utf8')
          const h = { ...upRes.headers }
          delete h['content-length']
          h['content-length'] = String(buf.length)
          res.writeHead(upRes.statusCode || 502, h)
          res.end(buf)
        })
        return
      }
      res.writeHead(upRes.statusCode || 502, upRes.headers)
      upRes.pipe(res)
    },
  )
  up.on('error', (e) => {
    log('转发失败: ' + e.message)
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('DSH 后端不可达（桌面版是否已关闭？）')
  })
  req.pipe(up)
}

function proxyUpgrade(req, socket, head) {
  const headers = rewriteHeaders(req)
  const up = http.request({ host: '127.0.0.1', port: BACK_PORT, method: req.method, path: req.url, headers })
  up.on('upgrade', (upRes, upSocket, upHead) => {
    const lines = ['HTTP/1.1 101 Switching Protocols']
    for (const [k, v] of Object.entries(upRes.headers)) {
      if (Array.isArray(v)) for (const one of v) lines.push(k + ': ' + one)
      else lines.push(k + ': ' + v)
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n')
    if (upHead && upHead.length) socket.write(upHead)
    upSocket.pipe(socket)
    socket.pipe(upSocket)
    const kill = () => {
      try { upSocket.destroy() } catch {}
      try { socket.destroy() } catch {}
    }
    upSocket.on('error', kill)
    socket.on('error', kill)
    upSocket.on('close', kill)
    socket.on('close', kill)
  })
  up.on('error', () => {
    try { socket.destroy() } catch {}
  })
  up.end()
}

/* ─────────────────────────── spawn 模式启动 ─────────────────────────── */

function startBackend() {
  return new Promise((resolve, reject) => {
    const args = [DSH_BIN, '--profile', PROFILE, '--host', '127.0.0.1', '--port', String(BACK_PORT_SPAWN), '--no-open', '--trusted-host', FRONT_AUTHORITY]
    log('启动后端: dsh --profile ' + PROFILE + ' --port ' + BACK_PORT_SPAWN)
    spawnChild = spawn(process.execPath, args, { cwd: WORK_DIR, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const timer = setTimeout(() => reject(new Error('后端 90 秒内没有输出 token')), 90000)
    let buf = ''
    spawnChild.stdout.on('data', (chunk) => {
      buf += chunk.toString()
      const m = buf.match(/dsh web:\s*(https?:\/\/[^\s]+)/g)
      if (m) {
        const withToken = m.map((s) => s.replace(/^dsh web:\s*/, '')).find((u) => u.includes('token='))
        if (withToken) {
          clearTimeout(timer)
          launchToken = new URL(withToken).searchParams.get('token')
          resolve()
        }
      }
    })
    spawnChild.stderr.on('data', (c) => process.stderr.write(c))
    spawnChild.on('exit', (code) => process.exit(code ?? 0))
  })
}

async function loginSpawnSession() {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: BACK_PORT, path: '/?token=' + encodeURIComponent(launchToken || ''), method: 'GET', headers: { host: BACK_ORIGIN } },
      (res) => {
        const sc = res.headers['set-cookie'] || []
        res.resume()
        const c = sc.map((s) => s.split(';')[0]).join('; ')
        if (!c) return reject(new Error('后端未签发会话 cookie'))
        FORCED_COOKIE = c
        resolve()
      },
    )
    req.on('error', reject)
    req.end()
  })
}

/* ─────────────────────────────── 主流程 ─────────────────────────────── */

async function main() {
  if (MODE === 'spawn') {
    BACK_PORT = BACK_PORT_SPAWN
    BACK_ORIGIN = FRONT_AUTHORITY
    await startBackend()
    await loginSpawnSession()
    log('spawn 模式：自起实例 127.0.0.1:' + BACK_PORT)
  } else {
    const port = probeDesktopPort()
    if (!port) throw new Error('没找到桌面版 DSH 的监听端口（Electron 是否在运行？）')
    BACK_PORT = port
    BACK_ORIGIN = '127.0.0.1:' + port
    FORCED_COOKIE = cookieFor(BACK_ORIGIN, readSessionSecret())
    log('attach 模式：接管桌面版 host 127.0.0.1:' + port)
  }

  const server = http.createServer(proxyRequest)
  server.on('upgrade', proxyUpgrade)
  server.on('clientError', (err, socket) => {
    try { socket.destroy() } catch {}
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(FRONT_PORT, '0.0.0.0', resolve)
  })

  const mobileUrl = 'http://' + FRONT_AUTHORITY + '/'
  console.log(
    '\nDSH 手机访问已就绪（' + (MODE === 'spawn' ? '独立实例' : '与桌面版同一 host') + '）\n' +
      '  手机 / 其它浏览器：' + mobileUrl + '\n' +
      '  后端：127.0.0.1:' + BACK_PORT + '\n\n' +
      (MODE === 'spawn' ? '' : '  提示：电脑上的 Electron 窗口和手机现在连的是同一个 host，\n        同一条会话两边会实时同步，不会再互相锁住。\n'),
  )

  try {
    fs.writeFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'current-url.txt'), mobileUrl + '\n', 'utf8')
  } catch {}

  const shutdown = () => {
    log('正在关闭…')
    try { spawnChild?.kill() } catch {}
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 1500)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((e) => {
  console.error('启动失败：' + e.message)
  process.exit(1)
})