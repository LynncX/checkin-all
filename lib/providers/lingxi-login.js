// lib/providers/lingxi-login.js — WPS 灵犀的弹出式网页登录
//
// 灵犀的桌面 App 只有 macOS / Windows 版，Linux / VPS 上没法走「读 App Cookies 库」
// 的老路。而网页版 lingxi.wps.cn 和 App 用的是**同一个接口、同一张 wps_sid cookie**，
// 所以登录可以直接弹一个浏览器窗口让用户登 WPS 账号，从窗口里抓 wps_sid 存进
// secrets.json —— 和 TeleAgent / 小浣熊的弹窗登录同一个套路。
//
// wps_sid 是长期凭证（日常使用会自动续期），比 App 凭据更适合做定时签到。

import { chromeExecutable, closeChrome, connectCdp, launchChrome, waitForCdp } from '../browser-login.js'

export { chromeExecutable }

export const ORIGIN = 'https://lingxi.wps.cn'
/** 开首页就行：未登录时 WPS 会自己弹登录框，登完回到灵犀页面 */
export const LOGIN_URL = ORIGIN
export const LOGIN_TIMEOUT_MS = 300_000
const POLL_INTERVAL_MS = 1_500
const VERIFY_RETRY_MS = 10_000
const REPORT_INTERVAL_MS = 15_000

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 本服务的错误码前缀（和其他 *-login.js 的风格一致） */
const CODES = {
  noBrowser: 'LX_NO_BROWSER',
  noTarget: 'LX_NO_TARGET',
  windowClosed: 'LX_WINDOW_CLOSED',
}

/** 用 sid 调一次任务列表，确认真的能登录（接口和签到用的是同一个） */
export async function verifySid(sid) {
  if (!sid) return null
  try {
    const response = await fetch(`${ORIGIN}/api/public/v1/tasks`, {
      headers: {
        accept: 'application/json',
        referer: `${ORIGIN}/`,
        'user-agent': UA,
        cookie: `wps_sid=${sid}`,
      },
      signal: AbortSignal.timeout(12_000),
    })
    if (!response.ok) return null
    const json = await response.json().catch(() => null)
    if (!json || json.result !== 'ok') return null
    const tasks = json.data && json.data.tasks
    if (!Array.isArray(tasks)) return null
    return { tasks, totalClaimed: Number(json.data.total_claimed_credits) || 0 }
  } catch {
    return null
  }
}

/** 从 CDP 的 getAllCookies 结果里挑 wps_sid（lingxi.wps.cn 优先，其次 .wps.cn） */
export function sidFromCookies(cookies) {
  const list = (Array.isArray(cookies) ? cookies : [])
    .filter((c) => c && c.name === 'wps_sid' && String(c.value || '').length > 20)
  const pick = list.find((c) => c.domain === 'lingxi.wps.cn')
    || list.find((c) => String(c.domain || '').endsWith('wps.cn'))
  return pick ? String(pick.value) : ''
}

/**
 * 轮询窗口里的 cookie，直到 wps_sid 验证通过。
 * 单独拆出来是为了能脱离浏览器测（client 只要有个 send 就行）。
 */
export async function waitForLogin({
  client,
  timeoutMs = LOGIN_TIMEOUT_MS,
  pollIntervalMs = POLL_INTERVAL_MS,
  verifyRetryMs = VERIFY_RETRY_MS,
  verify = verifySid,
  onProgress = () => {},
  signal = null,
  now = () => Date.now(),
} = {}) {
  const startedAt = now()
  const deadline = startedAt + timeoutMs
  let lastCheckedAt = 0
  let lastReport = startedAt
  while (now() < deadline) {
    if (signal && signal.aborted) {
      throw Object.assign(new Error('登录已取消'), { code: 'LX_LOGIN_ABORTED' })
    }
    let cookies = []
    try {
      const result = await client.send('Network.getAllCookies')
      cookies = (result && result.cookies) || []
    } catch {
      throw Object.assign(new Error('登录窗口被关掉了'), { code: CODES.windowClosed })
    }
    const sid = sidFromCookies(cookies)
    if (sid && now() - lastCheckedAt > verifyRetryMs) {
      lastCheckedAt = now()
      onProgress({ phase: 'verifying' })
      const data = await verify(sid)
      if (data) {
        onProgress({ phase: 'done' })
        return { wps_sid: sid, ...data }
      }
    }
    if (now() - lastReport > REPORT_INTERVAL_MS) {
      lastReport = now()
      onProgress({ phase: 'waiting', elapsedMs: now() - startedAt })
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs))
  }
  throw Object.assign(new Error('等登录超时了，再点一次「登录」'), { code: 'LX_LOGIN_TIMEOUT' })
}

/**
 * 打开窗口 → 等用户登录 WPS → 抓 wps_sid。
 * 返回 { wps_sid }，失败抛带 code 的错。
 */
export async function runBrowserLogin({
  profileDir,
  timeoutMs = LOGIN_TIMEOUT_MS,
  executable = null,
  url = LOGIN_URL,
  onProgress = () => {},
  verify = verifySid,
  signal = null,
} = {}) {
  if (!profileDir) throw new Error('缺少 profileDir')
  const { child, port } = await launchChrome({ executable, profileDir, url, noBrowserCode: CODES.noBrowser })
  let client = null
  try {
    const up = await waitForCdp(port)
    if (!up) {
      throw Object.assign(
        new Error('浏览器没能启动调试端口（可能这个登录窗口已经开着）。把多开的 Chrome 窗口关掉再点「登录」'),
        { code: 'LX_CDP_UNREACHABLE' },
      )
    }
    client = await connectCdp(port, CODES)
    await client.send('Network.enable')
    onProgress({ phase: 'waiting' })
    return await waitForLogin({ client, timeoutMs, verify, onProgress, signal })
  } finally {
    if (client) client.close()
    await closeChrome({ child, profileDir })
  }
}
