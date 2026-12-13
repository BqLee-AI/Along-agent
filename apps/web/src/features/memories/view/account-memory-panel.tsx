'use client';

import { Button } from '@lorelum/lumen-ui/components/button';
import { ErrorNotice } from '@/shared/ui/page';
import { ReadControls } from '@/shared/ui/read-controls';
import { useAccountMemory } from '../viewmodel/use-account-memory';
import { useMemoryAuthorization } from '../viewmodel/use-memory-authorization';
import { AccountMemoryFieldsForm } from './account-memory-fields';
import { SharedMemoryTopic } from './account-memory-topic';
import { MemoryLearningForm } from './memory-learning-form';

export function AccountMemoryPanel({ onAuthorizationSaved }: { onAuthorizationSaved: () => void }) {
  const vm = useAccountMemory();
  const authorization = useMemoryAuthorization(() => {
    onAuthorizationSaved();
    void vm.read(true);
  });
  return (
    <section aria-labelledby="shared-memory-heading" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="shared-memory-heading" className="type-title-sm">
          账号共享记忆
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="glass"
            aria-expanded={authorization.open}
            aria-controls="memory-learning-settings"
            disabled={authorization.busy}
            onClick={authorization.toggle}
          >
            学习与模型授权
          </Button>
          <Button
            type="button"
            variant="glass"
            disabled={vm.busy}
            aria-expanded={vm.adding}
            aria-controls="account-memory-editor"
            onClick={vm.toggleEditor}
          >
            {vm.adding ? '取消添加' : '添加共享记忆'}
          </Button>
        </div>
      </div>
      <p className="type-body-sm text-muted-foreground">
        此处的认识可供本人现在和以后创建的 Bot 使用。原有记忆不会自动加入。
      </p>
      <div
        id="account-memory-editor"
        hidden={!vm.adding}
        className="along-settings-surface space-y-3 p-4"
      >
        {vm.adding && (
          <AccountMemoryFieldsForm busy={vm.busy} onSave={(fields) => void vm.create(fields)} />
        )}
        {vm.error && <ErrorNotice message={vm.error} />}
      </div>
      <div
        id="memory-learning-settings"
        hidden={!authorization.open}
        className="along-settings-surface space-y-3 p-4"
      >
        {authorization.settings ? (
          <MemoryLearningForm
            key={authorization.settings.revision}
            settings={authorization.settings}
            busy={authorization.busy}
            save={(input) => void authorization.save(input)}
          />
        ) : authorization.readError ? (
          <ErrorNotice message={authorization.readError}>
            <Button type="button" variant="glass" onClick={authorization.retry}>
              重试读取授权
            </Button>
          </ErrorNotice>
        ) : authorization.open ? (
          <p role="status">正在读取学习授权…</p>
        ) : null}
        {authorization.saveError && <ErrorNotice message={authorization.saveError} />}
        {authorization.saved && <p role="status">学习授权已保存。</p>}
      </div>
      {vm.saved && <p role="status">账号共享记忆已保存。</p>}
      {vm.state.loaded && !vm.state.error && !vm.state.items.length && (
        <p className="type-body-sm text-muted-foreground">
          暂无账号共享记忆。可以先添加一项，或授权后台学习。
        </p>
      )}
      {vm.groups.size > 0 && (
        <section aria-label="对我的认识" className="space-y-2">
          <h3 className="font-medium">对我的认识</h3>
          {Array.from(vm.groups, ([label, members]) => (
            <details key={label} className="along-workspace-card p-3">
              <summary className="cursor-pointer py-2">
                <strong>{label}</strong>
                <span className="ml-2 text-muted-foreground">
                  {members
                    .filter((item) => item.topic)
                    .slice(0, 3)
                    .map((item) => item.topic!.title)
                    .join('、')}
                </span>
              </summary>
              <ul className="mt-1 divide-y divide-separator" aria-label={label}>
                {members.map((item) => (
                  <SharedMemoryTopic
                    key={`${item.id}:${item.revision}:${item.status}`}
                    item={item}
                    changed={() => void vm.read(true)}
                  />
                ))}
              </ul>
            </details>
          ))}
        </section>
      )}
      <ReadControls state={vm.state} read={vm.read} label="共享记忆" compact />
    </section>
  );
}
