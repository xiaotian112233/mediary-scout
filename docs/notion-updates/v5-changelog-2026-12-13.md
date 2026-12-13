# 巡影优化更新记录 · v5（2026-12-13）

## 1. Agent 配置接口静默忽略多时段巡检参数（`dailySweepTimes`）
- 根因：网页端设置保存 JSON 数组到 `daily_sweep_times`，调度器也优先读取 `daily_sweep_times`；但 `apps/web/lib/agent-api/config-io.ts` 仅识别单值 `dailySweepTime`（正则 `/^\d{2}:\d{2}$/`），传入 `dailySweepTimes` 时被静默忽略（返回 `updated: []`），且只写入旧键 `daily_sweep_time`。
- 修复：在 `apps/web/lib/agent-api/config-io.ts` 中新增 `dailySweepTimes?: string[]` 读写支持，同时兼容逗号分隔的 `dailySweepTime`（如 `"06:00,21:00"`）；校验 `HH:MM` 与数量上限后去重排序，同步写入 `daily_sweep_times` 与 `daily_sweep_time`（首时段）。
- 验证：语法转译校验及 4 套回归测试套件共 24 项用例全部通过，新增/改动文件保持 LF 换行，生成并校验 `xunying1-v5-dual-sweep-fix.zip`。
