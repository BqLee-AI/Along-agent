'use client';

import { Button } from '@lorelum/lumen-ui/components/button';
import { ErrorNotice } from '@/shared/ui/page';
import { useOfficeLearning } from '../viewmodel/use-office-learning';
import { OfficeLearningCoverage } from './office-learning-coverage';
import { OfficeLearningGrant } from './office-learning-grant';
import { OfficeRootPicker } from './office-root-picker';

const purposes = ['documents', 'calendar'] as const;

export function OfficeLearningPanel() {
  const vm = useOfficeLearning();
  const { status, confirmation } = vm;
  return (
    <section
      aria-labelledby="office-learning-heading"
      className="along-settings-surface space-y-4 p-4 sm:p-5"
    >
      <header className="space-y-1">
        <h2 id="office-learning-heading" className="type-title-sm">
          连接我的飞书
        </h2>
        <p className="type-body-sm text-muted-foreground">
          扫码授权后自动发现并同步你的飞书云盘与可见知识库，持续提炼长期记忆与主动简报；你随时可移出任意范围或断开。
        </p>
      </header>
      {vm.notice && (
        <p role="status" className="type-body-sm">
          {vm.notice}
        </p>
      )}
      {!status && !vm.statusError && (
        <p role="status" className="type-body-sm text-muted-foreground">
          正在检查本人授权…
        </p>
      )}
      {vm.statusError && (
        <div className="space-y-2">
          <ErrorNotice message={vm.statusError} />
          <Button type="button" size="sm" variant="glass" onClick={vm.refresh}>
            重新检查授权
          </Button>
        </div>
      )}
      {vm.operationError && <ErrorNotice message={vm.operationError} />}
      {status && (
        <>
          {!status.configured && (
            <p className="type-body-sm text-muted-foreground">
              请先扫码绑定下方的飞书机器人，绑定后将自动复用其应用凭据开启个人资料与记忆学习。
            </p>
          )}
          <div className="divide-y divide-separator">
            {purposes.map((purpose) => {
              const target = { type: 'disconnect', purpose } as const;
              return (
                <OfficeLearningGrant
                  key={purpose}
                  purpose={purpose}
                  connection={status.connections[purpose]}
                  configured={status.configured}
                  device={vm.device}
                  busy={vm.busy}
                  confirming={
                    confirmation?.type === 'disconnect' && confirmation.purpose === purpose
                  }
                  startDevice={() => vm.startDevice(purpose)}
                  cancelDevice={vm.cancelDevice}
                  authorize={() => vm.authorize(purpose)}
                  promptDisconnect={() => vm.setConfirmation(target)}
                  cancelDisconnect={() => vm.setConfirmation(undefined)}
                  disconnect={() => vm.confirm(target)}
                />
              );
            })}
          </div>
          {status.configured &&
            status.connections.documents.state === 'connected' &&
            (() => {
              const docRoots = status.roots.filter((root) => root.kind !== 'calendar');
              const scanningRoots = docRoots.filter(
                (root) => root.status === 'pending' || root.status === 'scanning',
              ).length;
              const summaryText =
                docRoots.length === 0
                  ? '当前尚未选择云盘文件夹或知识空间；如需同步资料，可在此手动添加范围。'
                  : scanningRoots > 0
                    ? `当前已选择 ${docRoots.length} 个资料范围（其中 ${scanningRoots} 个待扫描或扫描中）；如需补充指定目录，可在此添加。`
                    : `当前已选择 ${docRoots.length} 个资料范围，可在下方核对各范围状态，或在此补充指定目录。`;
              return (
                <section aria-labelledby="office-picker-heading" className="space-y-2">
                  <h3 id="office-picker-heading" className="type-body-sm font-medium">
                    补充或调整学习范围
                  </h3>
                  <p className="type-body-sm text-muted-foreground">{summaryText}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="glass"
                      disabled={vm.busy}
                      onClick={() => vm.browse({ kind: 'wiki', path: [] })}
                    >
                      选择知识空间
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="glass"
                      disabled={vm.busy}
                      onClick={() => vm.browse({ kind: 'drive', path: [] })}
                    >
                      选择云盘文件夹
                    </Button>
                  </div>
                  <OfficeRootPicker
                    picker={vm.picker}
                    target={vm.browseTarget}
                    busy={vm.busy}
                    browse={vm.browse}
                    add={vm.add}
                    close={vm.closePicker}
                  />
                </section>
              );
            })()}
          <OfficeLearningCoverage
            status={status}
            busy={vm.busy}
            removingId={confirmation?.type === 'remove' ? confirmation.id : undefined}
            promptRemove={({ id, title }) => vm.setConfirmation({ type: 'remove', id, title })}
            cancel={() => vm.setConfirmation(undefined)}
            remove={({ id, title }) => vm.confirm({ type: 'remove', id, title })}
          />
        </>
      )}
    </section>
  );
}
