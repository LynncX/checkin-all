// lib/browser-login.js — 弹窗式登录共用的浏览器机械部分
//
// 「弹一个独立 Chrome 窗口让用户自己登、然后从窗口里读凭据」这套流程，
// TeleAgent / 小浣熊 / 灵犀都在用。这里只放和服务无关的部分：
// 找浏览器、起窗口（带调试端口）、等 CDP、极简 CDP 客户端、关窗口。
// 各服务的登录页、cookie 挑选、凭据校验仍然在各自的 *-login.js 里。
//
// 为什么要独立 profile：默认 profile 正被日常 Chrome 占用，抢不过来；也不该把
// 用户的浏览数据一起读走。独立 profile 还能留着重用，下次登录往往已是登录态。
//
// 错误码是契约（test/ 断言 + 面板匹配），所以这里的函数都接受调用方传自己的
// 前缀码（noBrowserCode / noTargetCode / windowClosedCode），不传用通用码。
//
// CDP 只用三个命令：Network.enable / Network.getAllCookies / Runtime.evaluate。
// Node 22 自带全局 WebSocket，不需要 puppeteer 这种重依赖。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

const CDP_TIMEOUT_MS = 20_000

/** 找到本机的 Chromium 系浏览器（Chrome 优先，其次 Edge / Brave / Chromium） */
export function chromeExecutable(platform = process.platform) {
  if (platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      join(process.env.HOME || '', 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    ]
    for (const file of candidates) {
      if (file && existsSync(file)) return file
    }
    return null
  }
  if (platform === 'win32') {
    const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']]
    const rels = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
      'Chromium\\Application\\chrome.exe',
    ]
    for (const root of roots) {
      if (!root) continue
      for (const rel of rels) {
        const file = join(root, rel)
        if (existsSync(file)) return file
      }
    }
    return null
  }
  const candidates = [
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
    '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/snap/bin/chromium',
  ]
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return null
}

/** 让系统挑一个空闲端口（和 Chrome 的 --remote-debugging-port=0 不同，这个能提前拿到号） */
async function freePort() {
  const { createServer } = await import('node:net')
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** 起一个带调试端口的 Chrome；返回 { child, port }。noBrowserCode：没找到浏览器时的错误码 */
export async function launchChrome({ executable, profileDir, url, port = null, noBrowserCode = 'NO_BROWSER' } = {}) {
  const exe = executable || chromeExecutable()
  if (!exe) {
    throw Object.assign(new Error('本机没找到 Chrome 或 Edge，装一个就能用「登录」按钮'), { code: noBrowserCode })
  }
  await mkdir(profileDir, { recursive: true, mode: 0o700 }).catch(() => {})
  // 上一次的窗口没关干净时，新进程会「附着」到旧实例上、调试端口根本不会开。
  // 先按 profile 路径收一遍残留（只匹配我们自己这个目录，不碰用户日常 Chrome）。
  if (process.platform !== 'win32') {
    try {
      spawn('pkill', ['-f', profileDir], { stdio: 'ignore' }).on('error', () => {})
      await new Promise((r) => setTimeout(r, 400))
    } catch { /* 尽力而为 */ }
  }
  const debugPort = port || await freePort()
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${debugPort}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--window-size=520,820',
    '--new-window',
    url,
  ]
  const child = spawn(exe, args, { detached: false, stdio: 'ignore' })
  child.on('error', () => {})
  // 调用方被关掉时别把登录窗口留成孤儿
  const onExit = () => { try { child.kill('SIGTERM') } catch { /* 已退出 */ } }
  process.once('exit', onExit)
  child.once('exit', () => process.removeListener('exit', onExit))
  return { child, port: debugPort, executable: exe }
}

/** 等 CDP 端口起来；超时返回 false（通常是 profile 被另一个 Chrome 占用） */
export async function waitForCdp(port, timeoutMs = CDP_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })
      if (response.ok) return true
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 300))
  }
  return false
}

/** 关掉这个 profile 对应的所有 Chrome 进程（主进程 + renderer/helper） */
export async function closeChrome({ child, profileDir } = {}) {
  try { if (child && !child.killed) child.kill('SIGTERM') } catch { /* 已退出 */ }
  try {
    if (profileDir && process.platform !== 'win32') {
      spawn('pkill', ['-f', profileDir], { stdio: 'ignore' }).on('error', () => {})
    }
  } catch { /* 尽力而为 */ }
  await new Promise((r) => setTimeout(r, 600))
}

/** 极简 CDP 客户端：只要 send(method, params)。
 * noTargetCode / windowClosedCode：页面没就绪 / 窗口被关的错误码（各服务有自己的前缀） */
export async function connectCdp(port, { noTargetCode = 'CDP_NO_TARGET', windowClosedCode = 'WINDOW_CLOSED' } = {}) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json()
  const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!page) throw Object.assign(new Error('浏览器窗口还没准备好，再试一次'), { code: noTargetCode })
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  let seq = 0
  const pending = new Map()
  ws.onmessage = (event) => {
    let msg = null
    try { msg = JSON.parse(event.data) } catch { return }
    if (!msg || !msg.id || !pending.has(msg.id)) return
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(msg.error.message || 'CDP 调用失败'))
    else resolve(msg.result)
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接浏览器超时')), 5000)
    ws.onopen = () => { clearTimeout(timer); resolve() }
    ws.onerror = () => { clearTimeout(timer); reject(new Error('连接浏览器失败')) }
  })
  // 窗口被用户关掉时 socket 会静默断开：不发 error、也不回响应。
  // 不在这里收尾，正在等响应的 send() 会永远挂着。
  let closed = false
  const windowClosed = () => Object.assign(new Error('登录窗口被关掉了'), { code: windowClosedCode })
  const failAll = (error) => {
    closed = true
    for (const [, { reject }] of pending) reject(error)
    pending.clear()
  }
  ws.onclose = () => failAll(windowClosed())
  const send = (method, params = {}) => {
    if (closed) return Promise.reject(windowClosed())
    return new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      try { ws.send(JSON.stringify({ id, method, params })) } catch (error) { pending.delete(id); reject(error) }
    })
  }
  return {
    send,
    close: () => { try { ws.close() } catch { /* 已关 */ } },
  }
}

/** 删掉登录用的 profile（换账号时用得到） */
export async function resetLoginProfile(profileDir) {
  if (!profileDir) return
  try { await rm(profileDir, { recursive: true, force: true }) } catch { /* 删不掉就算了 */ }
}
