# checkin-all

每日自动签到领积分，独立 CLI（无 dsh 依赖）。fork 自 [dsh-checkin-all](https://github.com/AIcivilization/dsh-checkin-all) v1.3.12（MIT），去除了 DeepSeek Harness 插件层，保留全部签到 provider 与 CLI。

内置：MiniMax Code / WPS 灵犀 / 百度 DuMate / AStudio / Qoder / Trae / 豆包 / 华为 CodeArts / 腾讯 WorkBuddy / 商汤小浣熊 / 天翼 AI / OfficeAce + Epic 免费游戏提醒。

## 用法

- `checkin-all status` — 所有服务状态 + 本周签到表
- `checkin-all checkin [服务]` — 立刻签到（不指定服务就全签；`--dry` 只看不领）
- `checkin-all login [服务]` — 登录（设备码 / 浏览器授权 / 弹窗自登）
- `checkin-all time 08:30` / `on` / `off` — 自动签到设置
- `checkin-all cron` — 静默签到（给 systemd/cron 用）

数据目录：`~/.local/share/checkin-all/`（可用环境变量 `CHECKIN_ALL_HOME` 覆盖）。凭据优先从本机 App 读取（如 MiniMax Code 的 `~/.minimax/auth/`）。

定时：systemd user unit `checkin-all.{service,timer}`（~/dotfiles/config/systemd/user/），每日 10:05 + 随机延迟；同一 service 里串跑 workbuddy 签到脚本。

## 与上游同步

`lib/` 与上游同构（仅改名 pluginHome→dataHome、数据目录、文案）。升级方式：从上游仓库整目录覆盖 `lib/ bin/ test/ web/`，再重跑 `npm test`，并重新应用本仓库的三处改名。

```bash
npm test   # node --test test/*.test.js
```
