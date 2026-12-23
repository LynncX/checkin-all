// lib/prune.js — 失效账号的识别与清理
//
// 多账号服务（灵犀 / 搭子 / TeleAgent / 小浣熊…）里总有一批早期批量导入、
// 凭据早已失效的账号：它们每天签到都失败，把日志和 state 刷得到处是 401。
// 这里从 state.json 里每个账号的**最近一次签到结果**里辨认「凭据失效」类失败，
// 供 `checkin-all prune` 列出 / 删除。
//
// 判据刻意收紧（宁可漏删不可误删）：outcome 必须是 failed，且 message 命中
// 凭据失效类信号（HTTP 4xx、明确的登录失效 / 过期文案、被重定向到登录页）。
// 「还没到账」「网络不可达」这类临时失败不会命中。
//
// state 里 key 的约定（mergeAccountResults / 各 provider 共同遵守）：
//   `m:<账号id>` → secrets.json 的 manual.<provider>.accounts 里 id 为 <账号id> 的那条
//   `local`      → 本机 App 自带的登录（没有可删的凭据记录，只能去 App 里退出）

import { listAccounts, removeAccount } from './checkin-secrets.js'
import { loadState, saveState } from './store.js'

/** 凭据失效类失败的信号（对 message 做匹配） */
export const AUTH_FAIL_RE = new RegExp([
  'HTTP 4\\d\\d',
  '登录已失效',
  '登录.{0,6}过期',
  '凭据.{0,6}过期',
  '凭证.{0,6}过期',
  '重新登录',
  '重新授权',
  'authorization_\\w+',
  'login\\.bce\\.baidu\\.com',
  'JWT 解析失败',
].join('|'))

/** 一个账号是不是「凭据失效」：最近一次签到失败且命中失效信号 */
export function isAuthFail(entry) {
  return Boolean(entry)
    && entry.ok === false
    && entry.outcome === 'failed'
    && AUTH_FAIL_RE.test(String(entry.message || ''))
}

/** 一个服务里的失效账号：[{ key, label, accountId, at, message }]。accountId 为 null = 本机 App 登录 */
export function authFailuresOf(providerState) {
  const accounts = (providerState && providerState.accounts) || {}
  return Object.entries(accounts)
    .filter(([, entry]) => isAuthFail(entry))
    .map(([key, entry]) => ({
      key,
      label: entry.label || key,
      accountId: key.startsWith('m:') ? key.slice(2) : null,
      at: entry.at || '',
      message: String(entry.message || '').slice(0, 120),
    }))
}

/**
 * 汇总若干服务的失效账号：[{ provider, short, entries }]
 * @param {string[]} providerIds 服务 id 列表（带 name/short 的元信息由调用方传）
 */
export async function prunePlan(providerIds, { env = process.env, metaOf = (id) => ({ id, short: id }) } = {}) {
  const state = await loadState(env)
  return providerIds.map((id) => ({
    provider: id,
    short: metaOf(id).short || id,
    entries: authFailuresOf(state.providers && state.providers[id]),
  }))
}

/**
 * 真正删除：把 plan 里每个能对应到 manual 账号记录的条目删掉。
 * 返回 { removed: [{provider, label}], skipped: [{provider, label, reason}] }。
 * key 对不上 secrets 记录（本机 App 登录、账号已被手动删过）只跳过不报错。
 */
export async function applyPrune(plan, { env = process.env } = {}) {
  const removed = []
  const skipped = []
  // state 也一起清：否则旧记录要等下一次签到才消失，prune 会「删了还在」
  const state = await loadState(env)
  let stateDirty = false
  for (const { provider, entries } of plan) {
    const own = state.providers && state.providers[provider]
    for (const entry of entries) {
      if (!entry.accountId) {
        skipped.push({ provider, label: entry.label, reason: '本机 App 的登录，没有可删的凭据记录' })
        continue
      }
      const known = (await listAccounts(provider, env)).some((a) => String(a.id) === entry.accountId)
      if (own && own.accounts && own.accounts[entry.key]) {
        delete own.accounts[entry.key]
        stateDirty = true
      }
      if (!known) {
        skipped.push({ provider, label: entry.label, reason: '凭据记录不存在（可能已删过）' })
        continue
      }
      await removeAccount(provider, entry.accountId, env)
      removed.push({ provider, label: entry.label })
    }
  }
  if (stateDirty) await saveState(state, env)
  return { removed, skipped }
}
