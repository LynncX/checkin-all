// test/prune.test.js — 失效账号识别与清理
//
// 覆盖：isAuthFail 的判据（凭据失效命中 / 临时失败不命中）、
// authFailuresOf 的 key → accountId 映射、applyPrune 真删 secrets + 清 state、
// 本机 App 账号（无 m: 前缀）只跳过不报错。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addAccount, listAccounts } from '../lib/checkin-secrets.js'
import { applyPrune, authFailuresOf, isAuthFail, prunePlan } from '../lib/prune.js'
import { loadState, recordAttempt, saveConfig } from '../lib/store.js'

async function tempEnv() {
  const dir = await mkdtemp(join(tmpdir(), 'dca-prune-'))
  return { dir, env: { ...process.env, HOME: dir, CHECKIN_ALL_HOME: join(dir, 'plugin'), DSH_CHECKIN_NO_APP_DISCOVERY: '' } }
}

test('isAuthFail：凭据失效命中，临时失败不命中', () => {
  const dead = { ok: false, outcome: 'failed', message: '主号：失败（灵犀接口返回 HTTP 401）' }
  assert.equal(isAuthFail(dead), true)
  assert.equal(isAuthFail({ ok: false, outcome: 'failed', message: 'TeleAgent 登录已失效（UserInfo JWT 解析失败）' }), true)
  assert.equal(isAuthFail({ ok: false, outcome: 'failed', message: '#3 签到失败 https://login.bce.baidu.com?redirect=…' }), true)
  // 临时失败：不是凭据问题，不该被删
  assert.equal(isAuthFail({ ok: false, outcome: 'failed', message: '网络不可达，签到跳过' }), false)
  assert.equal(isAuthFail({ ok: false, outcome: 'failed', message: '每日积分还没到账（服务端 00:00 自动发）' }), false)
  assert.equal(isAuthFail({ ok: true, outcome: 'claimed', message: '' }), false)
})

test('applyPrune：删除 secrets 记录 + 清掉 state 里的旧记录', async () => {
  const { env } = await tempEnv()
  try {
    await saveConfig({ enabled: true, providers: null }, env)
    await addAccount('lingxi', { wps_sid: 'dead-sid', name: '死号' }, env)
    await addAccount('lingxi', { wps_sid: 'alive-sid', name: '活号' }, env)

    // 模拟一次签到记账：死号失败（凭据失效）、活号成功
    await recordAttempt('lingxi', {
      ok: true, outcome: 'already_claimed', provider: 'lingxi', trigger: 'manual',
      day: '2026-12-23', timeZone: 'Asia/Shanghai', points: 0,
      message: '2/2 个账号',
      perAccount: [
        { key: 'm:1', label: '死号', ok: false, outcome: 'failed', message: '签到失败（灵犀接口返回 HTTP 401）' },
        { key: 'm:2', label: '活号', ok: true, outcome: 'already_claimed', message: '已经签过了' },
      ],
    }, env)

    const plan = await prunePlan(['lingxi'], { env })
    assert.equal(plan[0].entries.length, 1)
    assert.equal(plan[0].entries[0].accountId, '1')

    const { removed, skipped } = await applyPrune(plan, { env })
    assert.deepEqual(removed, [{ provider: 'lingxi', label: '死号' }])
    assert.equal(skipped.length, 0)

    const accounts = await listAccounts('lingxi', env)
    assert.equal(accounts.length, 1)
    assert.equal(accounts[0].wps_sid, 'alive-sid')

    const state = await loadState(env)
    assert.deepEqual(Object.keys(state.providers.lingxi.accounts), ['m:2'])
  } finally {
    await rm(join(env.HOME), { recursive: true, force: true }).catch(() => {})
  }
})

test('applyPrune：本机 App 账号（无 m: 前缀）跳过不报错', async () => {
  const { env } = await tempEnv()
  try {
    await saveConfig({ enabled: true, providers: null }, env)
    await recordAttempt('lingxi', {
      ok: true, outcome: 'claimed', provider: 'lingxi', trigger: 'manual',
      day: '2026-12-23', timeZone: 'Asia/Shanghai', points: 100,
      message: '本机灵犀',
      perAccount: [
        { key: 'local', label: '本机灵犀', ok: false, outcome: 'failed', message: '签到失败（灵犀接口返回 HTTP 401）' },
      ],
    }, env)

    const plan = await prunePlan(['lingxi'], { env })
    assert.equal(plan[0].entries.length, 1)
    assert.equal(plan[0].entries[0].accountId, null)

    const { removed, skipped } = await applyPrune(plan, { env })
    assert.equal(removed.length, 0)
    assert.equal(skipped.length, 1)
    assert.match(skipped[0].reason, /本机 App/)
  } finally {
    await rm(join(env.HOME), { recursive: true, force: true }).catch(() => {})
  }
})

test('prunePlan：没有失效账号时返回空 entries', async () => {
  const { env } = await tempEnv()
  try {
    const plan = await prunePlan(['lingxi'], { env })
    assert.deepEqual(plan[0].entries, [])
  } finally {
    await rm(join(env.HOME), { recursive: true, force: true }).catch(() => {})
  }
})
