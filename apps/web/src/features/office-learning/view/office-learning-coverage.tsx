'use client';

import { Button } from '@lorelum/lumen-ui/components/button';
import { DisconnectConfirmation } from '@/features/capabilities/view/connection-card';
import type { OfficeStatus } from '../model/office-learning';
import { rootKindLabel } from './office-root-picker';

const rootStatus = {
  pending: '等待后台读取',
  scanning: '正在发现和读取资料',
  ready: '最近一次检查已完成',
  partial: '部分资料未能读取',
  permission_denied: '权限不足或范围已不存在',
  temporary_failure: '暂时无法检查，后台会重试',
};
const coverageStatus = {
  read: '读取成功',
  unsupported: '不支持读取',
  permission_denied: '权限不足或已不存在',
  temporary_failure: '暂时读取失败',
  too_large: '超出读取大小限制',
};
const formatNames: Record<string, string> = {
  docx_plain_text: '新版飞书文档文字（Docx）',
  docx: '新版飞书文档',
  calendar_primary_14_days: '主日历近期日程（14 天）',
  calendar: '主日历日程',
  doc: '旧版飞书文档',
  sheet: '电子表格',
  bitable: '多维表格',
  slides: '幻灯片',
  mindnote: '思维笔记',
  file: '普通文件',
  shortcut: '快捷方式',
  docx_embedded_resources: 'Docx 内嵌资源及同步引用',
};

type OfficeRoot = OfficeStatus['roots'][number];

export function OfficeLearningCoverage({
  status,
  busy,
  removingId,
  promptRemove,
  cancel,
  remove,
}: {
  status: OfficeStatus;
  busy: boolean;
  removingId?: string;
  promptRemove: (root: OfficeRoot) => void;
  cancel: () => void;
  remove: (root: OfficeRoot) => void;
}) {
  return (
    <>
      {status.roots.length > 0 && (
        <section aria-labelledby="office-coverage-heading" className="space-y-2">
          <h3 id="office-coverage-heading" className="type-body-sm font-medium">
            已选范围与读取覆盖
          </h3>
          <ul className="divide-y divide-separator">
            {status.roots.map((root) => {
              const purpose = root.kind === 'calendar' ? 'calendar' : 'documents';
              const active = status.configured && status.connections[purpose].state === 'connected';
              const confirming = root.id === removingId;
              return (
                <li key={root.id} className="space-y-1 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="type-body-sm min-w-0 wrap-anywhere">
                      {root.title}{' '}
                      <span className="text-muted-foreground">· {rootKindLabel[root.kind]}</span>
                    </p>
                    {root.kind !== 'calendar' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="clear"
                        aria-expanded={confirming}
                        disabled={busy || confirming}
                        aria-label={`移出 ${root.title}`}
                        onClick={() => promptRemove(root)}
                      >
                        移出
                      </Button>
                    )}
                  </div>
                  <p className="type-body-sm text-muted-foreground">
                    {active ? rootStatus[root.status] : '读取已停止'}
                  </p>
                  {root.coverage.length > 0 && (
                    <ul className="flex flex-wrap gap-x-4 gap-y-1">
                      {root.coverage.map((coverage) => (
                        <li
                          key={`${coverage.format}/${coverage.state}`}
                          className="type-body-sm text-muted-foreground"
                        >
                          {formatNames[coverage.format] ?? coverage.format}：
                          {coverageStatus[coverage.state]} {coverage.count}
                        </li>
                      ))}
                    </ul>
                  )}
                  {confirming && (
                    <DisconnectConfirmation
                      label="确认移出"
                      busy={busy}
                      onConfirm={() => remove(root)}
                      onCancel={cancel}
                    >
                      移出「{root.title}」？此操作不修改飞书内容。
                    </DisconnectConfirmation>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {status.formats.supported.length > 0 && (
        <details className="along-disclosure type-body-sm text-muted-foreground">
          <summary className="cursor-pointer">支持读取的内容</summary>
          <p>
            {status.formats.supported.map((format) => formatNames[format] ?? format).join('、')}
            。其他格式只统计数量，不读内容。不会读取内嵌资源、附件或同步引用。
          </p>
        </details>
      )}
    </>
  );
}
