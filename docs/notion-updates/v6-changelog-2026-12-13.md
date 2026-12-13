# 巡影优化更新记录 · v6（2026-12-13）

## 1. 修复两处已核实倒退
- `packages/workflow/src/acquisition-v2/media-quality.ts`：移除 `RE_CAM` 中裸 `ts`/`tc` 标记并保留说明注释，补回 `Show.S01E05.ts` / `Show.S01E06.m2ts` 的 `isCamOrPreRelease === false` 回归用例。
- `packages/workflow/src/acquisition-v2/smart-advisor.ts`：合并候选字段时改用条件对象展开（`password`、`sizeBytes`、`datetime`），避免 `exactOptionalPropertyTypes: true` 下显式写入 `undefined` 导致 `tsc` 构建失败。

## 2. 合入 5 项 GitHub 生态借鉴优化（`packages/workflow/src/acquisition-v2/v6-optimizations.ts`）
- 插件级熔断隔离（`SearchSourceCircuitBreaker`）：按搜索源记录连续失败次数并进入冷却窗口，避免单源故障拖垮整轮巡检。
- 按周更日排班节流（`shouldRunTitlePatrolOnDay`）：已追平剧目仅在周更日触发联网检索，缺集补齐与用户手动请求始终放行。
- 跨条目文件指纹去重（`detectCrossTitleFingerprintDuplicates`）：支持摘要一致与 `512 KiB` 封装头误差范围内的跨 TMDB 重复识别。
- 受控三方联动删除（`planLinkedDeletion`）：去重汇总待清理夸克目录与 Notion 记录并强制挂起确认门槛。
- 搜索源探测安全校验（`validateProbeBaseUrl`）：对齐上游 `CVE-2026-125359` 修复，校验管理员角色并拦截回环及私网探测地址。

## 3. 验证与合入说明
- 5 套零依赖回归测试套件共 30 项用例全部通过，新增与改动文件保持 LF 换行。
- 与线上分支合并时以 `020f38f` 为底包增量合入新增模块及 `config-io.ts` 多时段 `dailySweepTimes` 修复。
