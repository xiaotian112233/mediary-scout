# 巡影优化更新记录 · v4（2026-12-13）

## 1. 未映电影在巡影库中被标为已完结但已获集数为 0
- 根因：巡影 `mediary_library` 对 `复仇者联盟5`（2026）与 `沙丘3`（2026）返回 `status="completed"` 且 `obtainedCount=0`，同步看板易误判已入库。
- 修复：新增 `normalizeTrackedMovieStatus`（`packages/workflow/src/acquisition-v2/notion-tri-sync.ts`），对 `type === "movie" && status === "completed" && obtainedCount === 0` 自动归类为 `reserved`（看板诊断：`未映误标完结`）。
- 验证：单元测试覆盖 `复仇者联盟5`、`沙丘3` 与已入库 `沙丘2` 对照场景。

## 2. 历史第六轮审查集号解析防坑规则合入 TypeScript 主链
- 根因：分辨率/年份裸数字（`1080`、`2160`、`2024`、`2026`）、修订号 `05v2`、多季裸集名（如 `武动乾坤` S07）以及连写多集包（`S01E05E06` / `S01E01-S01E20`）存在误判或丢季风险。
- 修复：升级 `packages/workflow/src/episode-code.ts`，新增 `isNoiseEpisodeNumber` 与 `parseMultiEpisodeSpan`，在 `episodeCodeFromFileName` 中支持显式 `seasonHint` 回填、剥离 `5.1声道` / `DDP5.1` 噪声，并正确解析 `05v2` 与 `EP.06`。
- 验证：单元测试逐条验证 `1080.mp4`、`2026.mkv`、`遮天.05v2.1080p.mkv`、`武动乾坤 第05集.mp4`（`seasonHint=7`）及 `遮天.S01E05E06.2160p.mkv`。

## 3. Notion 更新日志与夸克整改清单标准化落盘
- 根因：跨平台任务完成后缺少自动生成的结构化 Notion 变更日志与确定性夸克清理改名清单。
- 修复：新增 `buildNotionChangelogMarkdown` 与 `scripts/quark-v4-remediation-plan.json`，全量新增/修改文件保持 LF 换行。
- 验证：LF 字节检查与全部回归测试套件通过，生成并校验 `xunying1-v4-full-optimized.zip`。
