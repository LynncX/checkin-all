#!/usr/bin/env node
// bin/xhx-claim-browser.mjs — 小浣熊每日积分「浏览器半自动领取」
//
// 原因（2026-12-15 抓包结论）：daily-claim 必须带阿里云验证码（字符串化 JSON），
// 无头环境无法领取；本脚本驱动你正在运行的 Chrome（经 chrome-devtools-mcp daemon）
// 打开/定位小浣熊页面并自动点击「领取」，验证码由你手动完成，随后脚本轮询流水确认到账。
//
// 创建：2026-12-15 (pi)
//
// 用法：
//   node bin/xhx-claim-browser.mjs                # 自动找小浣熊标签页（没有就新开），点领取并等待确认
//   node bin/xhx-claim-browser.mjs --page 48      # 指定 pageId
//   node bin/xhx-claim-browser.mjs --timeout 180  # 等待到账的秒数（默认 180）
//   node bin/xhx-claim-browser.mjs -h

import { execFileSync } from 'node:child_process'
import { Runner } from '../lib/runner.js'

const args = process.argv.slice(2)
if (args.includes('-h') || args.includes('--help')) {
  console.log(import.meta.filename.replace(/^.*\//, '') + ' — 小浣熊每日积分浏览器半自动领取')
  console.log('用法: node bin/xhx-claim-browser.mjs [--page <id>] [--timeout <秒>] [-h]')
  console.log('前置: chrome-devtools-mcp daemon 运行中（chrome-devtools status）')
  process.exit(0)
}
const pageFlag = args.includes('--page') ? Number(args[args.indexOf('--page') + 1]) : null
const timeoutSec = args.includes('--timeout') ? Number(args[args.indexOf('--timeout') + 1]) || 180 : 180

const cli = (cmdArgs, { json = false } = {}) => {
  const out = execFileSync('chrome-devtools', cmdArgs, { encoding: 'utf8', timeout: 60_000 })
  return json ? JSON.parse(out.replace(/^[\s\S]*?\n/, '')) : out
}
const sh = (s) => console.log(`\x1b[2m$ chrome-devtools ${s}\x1b[0m`)

/** 找小浣熊标签页，没有就新开一个 */
async function findPage() {
  if (pageFlag) return pageFlag
  sh('list_pages')
  const out = cli(['list_pages'])
  for (const line of out.split('\n')) {
    const m = line.match(/^(\d+): .*\((https?:\/\/[^)]*xiaohuanxiong[^)]*)\)/)
    if (m) return Number(m[1])
  }
  sh('new_page https://xiaohuanxiong.com/work/home')
  const created = cli(['new_page', 'https://xiaohuanxiong.com/work/home?lang=zh'])
  const m = created.match(/pageId[":\s]+(\d+)/i) || created.match(/^(\d+):/m)
  if (!m) throw new Error('新开标签页失败，无法解析 pageId：' + created.slice(0, 200))
  return Number(m[1])
}

/** 在页面里点「领取」。返回是否疑似点到了 */
async function clickClaim(pageId) {
  const fn = `() => {
    // 官网前端领取触发器：id 以 daily-claim- 开头且以 -trigger 结尾
    const trig = document.querySelector('[id$="-trigger"][id^="daily-claim"]')
    if (trig) { trig.click(); return 'clicked trigger ' + trig.id }
    // 兜底：找可见的、文本含「领取」的按钮/可点元素
    const cands = [...document.querySelectorAll('button, [role="button"], a, div, span')]
      .filter(e => e.getClientRects().length && /领取|立即领取/.test(e.textContent || '')
        && e.textContent.length < 30 && e.children.length <= 2)
    if (cands.length) { cands[0].click(); return 'clicked ' + cands[0].tagName + ' "' + cands[0].textContent.trim().slice(0, 20) + '"' }
    return 'not_found'
  }`
  sh(`evaluate_script <click> --pageId ${pageId}`)
  const res = cli(['evaluate_script', fn, '--pageId', String(pageId)])
  console.log(res.trim())
  return !/not_found/.test(res)
}

/** 轮询流水确认今天到账 */
async function waitGrant(runner, deadline) {
  const xhx = runner.providers?.get?.('xiaohuanxiong')
  if (!xhx) throw new Error('runner 里找不到 xiaohuanxiong provider')
  while (Date.now() < deadline) {
    try {
      const panel = await xhx.panel()
      if (panel && panel.claimable === false) return panel
    } catch (e) {
      console.log('查询流水失败（继续重试）：', e.message)
    }
    await new Promise((r) => setTimeout(r, 10_000))
  }
  return null
}

// ── main ──
const pageId = await findPage()
console.log(`使用标签页 pageId=${pageId}`)
const clicked = await clickClaim(pageId)
if (!clicked) {
  console.log('\n⚠️  没自动点到领取按钮，请你在该标签页里手动点「领取」。')
} else {
  console.log('\n✔ 已点击领取。请在浏览器里完成滑块验证码（如弹出）。')
}
console.log(`开始轮询到账状态（每 10s 一次，最多 ${timeoutSec}s）…`)
const runner = new Runner({ log: () => {} })
const panel = await waitGrant(runner, Date.now() + timeoutSec * 1000)
if (panel) {
  console.log(`\n✅ 到账：今日 +${panel.dailyGrantPoints} 积分，可用 ${panel.accountCredits} 积分`)
} else {
  console.log(`\n⏳ ${timeoutSec}s 内没检测到到账。可能验证码没完成或领取失败，可重跑本脚本或手动检查。`)
  process.exit(1)
}
