# @along/office-materials

共享的办公资料处理包，为 Web 对话中的任务表分析、版本对比和资料报告，以及 API 的浏览器下载 CSV 报告提供一致的处理逻辑。

## 代表性导出

- `readOfficeFile(file, limit)`：按调用方指定的字节上限读取非空 UTF-8 文件；`OFFICE_CSV_BYTES` 为 1 MiB，`OFFICE_NOTES_BYTES` 为 48 KiB。
- `analyzeOfficeCsv(csv, cutoff)`：按负责人汇总任务，识别逾期、缺日期、非法日期及异常状态，返回 `OfficeAnalysis`（含统计、CSV 和 Markdown）。
- `compareOfficeCsv(previous, current)`：按 `task_id` 比较两个任务表，返回 `OfficeComparison`（新增、延期、本次完成、新版缺失统计及 Markdown）。
- `officeReport(analysis, notes, summary)`：组合资料报告，优先使用传入的纪要摘要，否则引用纪要原文。

## 使用方式

在工作区消费者中声明 `"@along/office-materials": "workspace:*"`，从包名导入：

```ts
import { analyzeOfficeCsv } from '@along/office-materials';

const csv = 'task_id,title,owner,due_date,status\n001,核对交付,李,2026-11-22,todo';
const report = analyzeOfficeCsv(csv, '2026-11-23');
```

任务 CSV 必须包含且仅包含以上五列（顺序可变），最多 5000 条记录，任务 ID 不可为空或重复。逾期统计仅计入早于截至日期的 `todo`、`in_progress`；版本对比拒绝非法日期及未知状态，避免将坏数据解释为真实变更。

## 职责边界

包内负责确定性资料转换、CSV 汇总输出的公式前缀处理及 Markdown 表格转义，不负责文件上传、联网下载、模型摘要、持久化或办公平台鉴权。文件输入大小由调用方在入口约束，不由 CSV 解析函数统一保证。

消费入口：[Web 资料组件](../../apps/web/src/features/conversations/view/office-materials.tsx)、[API CSV 下载工具](../../apps/api/src/agent/tools/browser-download.ts)。相关能力见 [办公资料交付设计](../../docs/design/24-native-office-delivery.md)。

## 测试与定位

从仓库根目录执行（先安装工作区依赖）：

```bash
bun test ./apps/web/test/office-materials.test.ts
bun run --filter @along/office-materials typecheck
bun run --filter @along/office-materials build
```

目前测试位于 [Web 单测](../../apps/web/test/office-materials.test.ts)，覆盖异常 CSV、精确 ID 比较、输出转义及文件编码等行为。包无独立测试脚本；完整导出见 [源码入口](src/index.ts)，Bun 可直接消费源码，其他默认消费 `dist/`。
