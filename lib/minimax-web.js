// lib/minimax-web.js — MiniMax web 端（agent.minimax.cn）的签到接口
//
// App 桌面端的凭据（~/.minimax/auth/）过期后 401，而网页端登录态是长期 JWT（cookie _token，
// 实测有效期约一年）。网页用的同一组接口，但鉴权和桌面端不一样：
//
//   1. 鉴权 token 放在 query（token=...）+ token 头里；只给 Authorization: Bearer 会
//      401 invalid access token —— 服务端按 query/头里的 token 取鉴权。
//   2. query 必须带全套设备指纹参数（device_platform / app_id / uuid / device_id /
//      user_id / unix ...），缺了会 401。这些值抄客户端 localStorage：
//      uuid = UNIQUE_USER_ID，user_id = user_detail_agent.userID，device_id = .realUserID（2026-12-16 实测）。
//   3. 签名和桌面端同一套（lib/signin.js 的 signRequest）。
//
// 凭证存 secrets.json 的 manual.minimaxWeb：{ token, uuid, deviceId, userId, origin?, savedAt? }
// token 过期（一年后）或换号时，重新从浏览器里取一份覆盖即可。

import { signRequest, normalizePanel, CLAIM_RESULT, SigninError, localTimeZone } from './signin.js'

export const WEB_ORIGIN_CN = 'https://agent.minimax.cn'

/** 校验一份 web 凭证是否字段齐全；返回错误信息或 null（合法） */
export function webEntryError(entry) {
  if (!entry || typeof entry !== 'object') return '还没有配置 MiniMax web 凭证'
  for (const key of ['token', 'uuid', 'deviceId', 'userId']) {
    if (!String(entry[key] || '').trim()) return `web 凭证缺字段 ${key}`
  }
  return null
}

/** 一次 web 请求的 query 参数（与网页 bundle 的拦截器一致，unix 每次现取） */
export function webQuery({ token, uuid, deviceId, userId, origin = WEB_ORIGIN_CN }, now = Date.now()) {
  const locale = (() => {
    try {
      const l = (Intl.DateTimeFormat().resolvedOptions().locale || '').toLowerCase()
      return l.startsWith('en') ? 'en' : 'zh'
    } catch { return 'zh' }
  })()
  return {
    device_platform: 'web',
    biz_id: '3',
    app_id: '3001',
    version_code: '22201',
    unix: String(now),
    timezone_offset: String(-60 * new Date(now).getTimezoneOffset()),
    sys_language: locale,
    lang: locale,
    uuid,
    device_id: deviceId,
    os_name: 'Linux',
    browser_name: 'Chrome',
    browser_language: 'en-US',
    browser_platform: 'Linux x86_64',
    user_id: userId,
    screen_width: '1920',
    screen_height: '1080',
    token,
    client: 'web',
    region: new URL(origin).hostname.endsWith('.cn') ? 'cn' : 'io',
  }
}

function webUrl(origin, path, query, timeZone) {
  const q = new URLSearchParams({ ...query, timezone_id: timeZone })
  return `${origin}/minimax-cloud/api/v1/signin/${path}?${q}`
}

async function callWeb(url, { token, method = 'GET', body, timeoutMs = 20_000 } = {}) {
  const payload = method === 'POST' ? (body ?? '{}') : ''
  const response = await fetch(url, {
    method,
    ...(method === 'POST' ? { body: payload } : {}),
    headers: {
      accept: 'application/json',
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      token,
      ...signRequest({ body: payload }),
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  if (!response.ok || !json) {
    const raw = String(text || '').trim().replace(/\s+/g, ' ')
    throw new SigninError('WEB_HTTP_ERROR', `web 接口返回 HTTP ${response.status}${raw ? `：${raw.slice(0, 120)}` : ''}`, text.slice(0, 300))
  }
  const base = json.base_resp || {}
  if (typeof base.status_code === 'number' && base.status_code !== 0) {
    throw new SigninError('WEB_BASE_ERROR', base.status_msg || 'web 接口被拒绝', base)
  }
  return json.data ?? json
}

/** 读 web 端签到表（days/today 与桌面端同构，直接复用 normalizePanel） */
export async function fetchPanelWeb(entry, { timeZone, timeoutMs, now = Date.now() } = {}) {
  const error = webEntryError(entry)
  if (error) throw new SigninError('WEB_NO_CREDENTIAL', error)
  const origin = entry.origin || WEB_ORIGIN_CN
  const tz = timeZone || localTimeZone()
  const query = webQuery(entry, now)
  const data = await callWeb(webUrl(origin, 'status', query, tz), { token: entry.token, timeoutMs })
  return { panel: normalizePanel(data), timeZone: tz }
}

/** web 端领今天的分 */
export async function claimWeb(entry, { timeZone, timeoutMs, now = Date.now() } = {}) {
  const error = webEntryError(entry)
  if (error) throw new SigninError('WEB_NO_CREDENTIAL', error)
  const origin = entry.origin || WEB_ORIGIN_CN
  const tz = timeZone || localTimeZone()
  const query = webQuery(entry, now)
  const data = await callWeb(webUrl(origin, 'claim', query, tz), { method: 'POST', token: entry.token, timeoutMs })
  const result = Number(data.claim_result) || 0
  return {
    claimResult: result,
    claimed: result === CLAIM_RESULT.claimed,
    alreadyClaimed: result === CLAIM_RESULT.alreadyClaimed,
    claimId: typeof data.claim_id === 'string' ? data.claim_id : '',
    dayNo: Number(data.day_no) || 0,
    points: Number(data.points) || 0,
    panel: data.panel ? normalizePanel(data.panel) : null,
    timeZone: tz,
  }
}
