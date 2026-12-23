// lib/providers/xiaohuanxiong-login.js — 小浣熊的弹出式登录
//
// 小浣熊只有网页登录，没有设备码/回调地址可走。做法：
//   1. 用**独立 user-data-dir** 起一个真的 Chrome 窗口（机械部分见 lib/browser-login.js，
//      用户自己输账号密码，插件全程不碰密码）；
//   2. 通过 CDP（Chrome DevTools Protocol）读这个窗口里 xiaohuanxiong.com 的
//      cookie，拿 xhx_token / raccoon_token；
//   3. 拿余额接口验证一次，真的通了才算登录成功，然后关窗口、把凭据写进
//      secrets.json。

import { chromeExecutable, closeChrome, connectCdp, launchChrome, waitForCdp } from '../browser-login.js'

export { chromeExecutable }
// epic.js 还从这里拿 closeChrome（历史导入路径，保留兼容）
export { closeChrome } from '../browser-login.js'

const HOST = 'https://xiaohuanxiong.com'
// 直接开登录页，不要开 /work/home：那边进去是首页，得用户自己找到「登录」再点一下。
// product_code=work 让它登完回办公端（积分就挂在那边），redirect_url 一起带上。
export const LOGIN_PAGE_URL = `${HOST}/login?product_code=work&redirect_url=%2Fwork%2Fhome`
export const LOGIN_URL = LOGIN_PAGE_URL
export const LOGIN_TIMEOUT_MS = 300_000
const POLL_INTERVAL_MS = 1_500
const VERIFY_RETRY_MS = 10_000
const REPORT_INTERVAL_MS = 15_000

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 本服务的错误码前缀（test/ 和面板按这些码匹配） */
const CODES = {
  noBrowser: 'XHX_NO_BROWSER',
  noTarget: 'XHX_NO_TARGET',
  windowClosed: 'XHX_WINDOW_CLOSED',
}

/** 从 CDP 的 getAllCookies 结果里挑出 xiaohuanxiong 域的 cookie，拼成请求头用的串 */
export function cookieHeaderFrom(cookies) {
  const list = (Array.isArray(cookies) ? cookies : [])
    .filter((c) => c && typeof c.name === 'string' && /xiaohuanxiong\.com$/i.test(String(c.domain || '')))
  if (!list.length) return ''
  return list.map((c) => `${c.name}=${c.value}`).join('; ')
}

/** cookie 串里像不像有登录态（xhx_token，或长度正常的 *raccoon_token） */
export function looksLoggedIn(cookieHeader) {
  const text = String(cookieHeader || '')
  if (/(^|;\s*)xhx_token=[^;\s]{20,}/.test(text)) return true
  return /(^|;\s*)[a-z0-9_]*raccoon_token=[^;\s]{20,}/i.test(text)
}

/** 用 cookie 调一次余额接口，确认这个 token 真的能用 */
/** 从 cookie 串里取 xhx_token：小浣熊真正认的是 Bearer，光给 cookie 会 401。 */
function tokenOf(cookieHeader) {
  return (/(?:^|;\s*)xhx_token=([^;\s]+)/.exec(String(cookieHeader || '')) || [])[1] || ''
}

/** 带上 cookie + Bearer 两套头：cookie 是顺手给的，Authorization 才是生效的那条。 */
function authHeaders(cookieHeader) {
  const headers = {
    accept: 'application/json',
    'accept-language': 'zh-CN,zh;q=0.9',
    origin: HOST,
    referer: LOGIN_URL,
    'user-agent': UA,
    cookie: cookieHeader,
  }
  const token = tokenOf(cookieHeader)
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

async function verifyCookie(cookieHeader) {
  try {
    const response = await fetch(`${HOST}/api/web/points/v1/balance`, {
      headers: authHeaders(cookieHeader),
      signal: AbortSignal.timeout(12_000),
    })
    if (!response.ok) return null
    const json = await response.json().catch(() => null)
    if (!json || typeof json.code !== 'number' || json.code !== 0) return null
    return json.data || {}
  } catch {
    return null
  }
}

/** 顺手读一下昵称，给账号起个名字 */
async function fetchNickname(cookieHeader) {
  try {
    const response = await fetch(`${HOST}/api/web/auth/v1/user_info`, {
      headers: authHeaders(cookieHeader),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return ''
    const json = await response.json().catch(() => null)
    const data = (json && json.data) || {}
    const candidates = [
      data.nick_name, data.nickname, data.name, data.user_name, data.username,
      data.display_name, data.phone, data.email, data.mobile,
    ]
    for (const value of candidates) {
      const text = String(value || '').trim()
      if (text) return text.slice(0, 24)
    }
    return ''
  } catch {
    return ''
  }
}

/**
 * 轮询窗口里的 cookie，直到拿到一个**验证能用**的登录态。
 * 单独拆出来是为了能脱离浏览器测（client 只要有个 send 就行）。
 */
export async function waitForLogin({
  client,
  timeoutMs = LOGIN_TIMEOUT_MS,
  pollIntervalMs = POLL_INTERVAL_MS,
  verifyRetryMs = VERIFY_RETRY_MS,
  verify = verifyCookie,
  nickname = fetchNickname,
  onProgress = () => {},
  signal = null,
  now = () => Date.now(),
} = {}) {
  const startedAt = now()
  const deadline = startedAt + timeoutMs
  // 游客状态下浏览器也会发 raccoon_token，但它换不出余额（401），
  // 所以「有 cookie」不等于「登录了」——必须验证通过才算。
  // 验证按时间节流：INGRESSCOOKIE 这类 cookie 会一直轮换，拿「变了就验」
  // 当触发条件等于每 pollIntervalMs 就打一次接口。
  let lastCheckedAt = 0
  let lastReport = startedAt
  while (now() < deadline) {
    if (signal && signal.aborted) {
      throw Object.assign(new Error('登录已取消'), { code: 'XHX_LOGIN_ABORTED' })
    }
    let cookies = []
    try {
      const result = await client.send('Network.getAllCookies')
      cookies = (result && result.cookies) || []
    } catch {
      throw Object.assign(new Error('登录窗口被关掉了'), { code: CODES.windowClosed })
    }
    const header = cookieHeaderFrom(cookies)
    if (header && looksLoggedIn(header) && now() - lastCheckedAt > verifyRetryMs) {
      lastCheckedAt = now()
      onProgress({ phase: 'verifying' })
      const balance = await verify(header)
      if (balance) {
        const name = await nickname(header)
        onProgress({ phase: 'done' })
        return {
          cookie: header,
          token: (/(?:^|;\s*)xhx_token=([^;\s]+)/.exec(header) || [])[1] || '',
          name,
          points: Number(balance.available_points || 0),
        }
      }
    }
    if (now() - lastReport > REPORT_INTERVAL_MS) {
      lastReport = now()
      onProgress({ phase: 'waiting', elapsedMs: now() - startedAt })
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs))
  }
  throw Object.assign(new Error('等登录超时了，再点一次「登录」'), { code: 'XHX_LOGIN_TIMEOUT' })
}

/**
 * 打开窗口 → 等用户登录 → 取 token。
 * 返回 { cookie, token, name, points }，失败抛带 code 的错。
 */
export async function runBrowserLogin({
  profileDir,
  timeoutMs = LOGIN_TIMEOUT_MS,
  executable = null,
  url = LOGIN_URL,
  onProgress = () => {},
  onConnected = null,
  verify = verifyCookie,
  nickname = fetchNickname,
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
        { code: 'XHX_CDP_UNREACHABLE' },
      )
    }
    client = await connectCdp(port, CODES)
    await client.send('Network.enable')
    if (onConnected) await onConnected(client)
    onProgress({ phase: 'waiting' })

    return await waitForLogin({ client, timeoutMs, verify, nickname, onProgress, signal })
  } finally {
    if (client) client.close()
    await closeChrome({ child, profileDir })
  }
}

/** 删掉登录用的 profile（换账号时用得到） */
export async function resetLoginProfile(profileDir) {
  if (!profileDir) return
  try { await import('node:fs/promises').then((m) => m.rm(profileDir, { recursive: true, force: true })) } catch { /* 删不掉就算了 */ }
}
