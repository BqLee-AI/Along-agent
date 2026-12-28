'use client';

import Link from '@/shell/view/workspace-link';
import { Bell, FileText, Files, Globe, Image as ImageIcon, RefreshCw, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Radio } from '@lorelum/lumen-ui/components/radio';
import { Select } from '@lorelum/lumen-ui/components/select';
import { ErrorNotice } from '@/shared/ui/page';
import { instant, softSpring } from '@/shared/ui/content-motion';
import type { ConversationTask } from '@/features/conversations/viewmodel/use-conversation-task';
import { ScopePaths } from './run-status-panel';

export function ComposerTrays({ task, reduced }: { task: ConversationTask; reduced: boolean }) {
  const workspace = task.workspaces.find((item) => item.workspace_id === task.workspaceId);
  const skillValue = task.skill ? `${task.skill.id}:${task.skill.revision}` : '';
  const selectableSkills = task.readingSkills || task.skillReadError ? [] : task.availableSkills;
  const showPreviousSkill =
    skillValue !== '' &&
    !selectableSkills.some(({ id, revision }) => `${id}:${revision}` === skillValue);

  return (
    <div className="max-h-[var(--along-tools-max,32dvh)] min-h-0 space-y-3 overflow-y-auto overscroll-contain empty:hidden">
      {task.attachments.length ? (
        <ul
          aria-label="待发送附件"
          data-testid="staged-attachments"
          className="flex flex-wrap gap-2 px-0.5 pb-1"
        >
          {task.attachments.map((item, index) => (
            <li
              key={item.objectId}
              className="along-pop-in flex min-w-0 max-w-full items-center gap-2 rounded-xl border border-separator/80 bg-muted/70 py-1 pl-1.5 pr-1 text-xs"
            >
              {item.kind === 'image' && item.previewUrl ? (
                <img
                  src={item.previewUrl}
                  alt={item.filename}
                  className="size-8 shrink-0 rounded-lg object-cover"
                />
              ) : item.kind === 'image' ? (
                <ImageIcon aria-hidden="true" className="ml-1 size-4 shrink-0 text-brand-ink" />
              ) : (
                <FileText aria-hidden="true" className="ml-1 size-4 shrink-0 text-brand-ink" />
              )}
              <div className="min-w-0">
                <p className="max-w-44 truncate font-medium" title={item.filename}>
                  {item.filename}
                </p>
                <p className="text-[11px] uppercase text-muted-foreground">
                  {item.kind} ·{' '}
                  {item.byteSize >= 1024 * 1024
                    ? `${(item.byteSize / (1024 * 1024)).toFixed(1)} MB`
                    : `${Math.max(1, Math.round(item.byteSize / 1024))} KB`}
                </p>
              </div>
              <button
                type="button"
                className="along-control grid size-6 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-background focus-visible:outline-2 focus-visible:outline-ring max-lg:size-9"
                disabled={task.active || task.uploadingAttachments}
                aria-label={`移除附件 ${item.filename}`}
                onClick={() => task.removeAttachment(index)}
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {task.files.length ? (
        <ul aria-label="待发送文件" className="flex flex-wrap gap-1.5 px-0.5 pb-1">
          {task.files.map((file, index) => (
            <li
              key={index}
              className="along-pop-in flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-separator/80 bg-muted/70 pl-2.5 pr-1 text-xs"
            >
              <Files aria-hidden="true" className="size-3.5 shrink-0 text-brand-ink" />
              <span className="truncate" title={file.name}>
                {file.name}
              </span>
              <button
                type="button"
                className="along-control grid size-6 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-background focus-visible:outline-2 focus-visible:outline-ring max-lg:size-9"
                disabled={task.active}
                aria-label={`移除 ${file.name}`}
                onClick={() => task.removeFile(index)}
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {task.intent !== 'browser' && (task.hasAssignedSkills || task.skill) ? (
        <div className="space-y-1 px-1 pb-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Label htmlFor="task-skill" className="shrink-0 text-sm">
              本条消息的技能
            </Label>
            <select
              id="task-skill"
              className="along-select along-control min-h-8 min-w-0 max-w-full rounded-control border border-separator bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
              value={skillValue}
              disabled={task.busy || task.sendUncertain}
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (!value) {
                  task.setSkill(null);
                  return;
                }
                const item = selectableSkills.find(
                  ({ id, revision }) => `${id}:${revision}` === value,
                );
                if (item) {
                  task.setSkill({ id: item.id, revision: item.revision, name: item.name });
                }
              }}
            >
              <option value="">由 Bot 按需加载（不指定技能）</option>
              {showPreviousSkill && task.skill ? (
                <option value={skillValue} disabled>
                  {task.skill.name} · 版本 {task.skill.revision}（待重新选择）
                </option>
              ) : null}
              {selectableSkills.map((item) => (
                <option
                  key={item.id}
                  value={`${item.id}:${item.revision}`}
                  title={item.description}
                >
                  {item.name} · 版本 {item.revision}
                  {selectableSkills.some(
                    (other) => other.id !== item.id && other.name === item.name,
                  )
                    ? ` · ${item.description} (${item.id.slice(0, 8)})`
                    : ''}
                </option>
              ))}
            </select>
            <Button
              type="button"
              variant="glass"
              color="default"
              size="icon"
              title="刷新可用技能"
              aria-label="刷新可用技能"
              disabled={task.readingSkills}
              onClick={() => void task.refreshSkills()}
            >
              <RefreshCw className="size-4" aria-hidden="true" />
            </Button>
          </div>
          {task.readingSkills ? (
            <p role="status" className="text-sm text-muted-foreground">
              正在读取可用技能…
            </p>
          ) : task.skillReadError ? (
            <ErrorNotice message={task.skillReadError} />
          ) : !task.availableSkills.length ? (
            <p className="text-sm text-muted-foreground">此 Bot 当前没有可用技能。</p>
          ) : null}
        </div>
      ) : null}

      <AnimatePresence initial={false}>
        {task.intent !== 'chat' ? (
          <motion.div
            key={`tool-chip-${task.intent}`}
            initial={reduced ? false : { opacity: 0, y: 6, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? undefined : { opacity: 0, y: -4, scale: 0.94 }}
            transition={reduced ? instant : softSpring}
            className="flex flex-wrap items-center gap-2 px-0.5"
          >
            <span
              className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-brand/35 bg-(--along-selection)/75 py-0.5 pl-2.5 pr-1 text-xs font-medium text-brand-ink"
              data-testid="selected-tool"
            >
              {task.intent === 'reminder' ? (
                <Bell className="size-3.5" aria-hidden="true" />
              ) : task.intent === 'browser' ? (
                <Globe className="size-3.5" aria-hidden="true" />
              ) : (
                <Files className="size-3.5" aria-hidden="true" />
              )}
              {task.intent === 'reminder'
                ? '创建提醒'
                : task.intent === 'browser'
                  ? '浏览器任务'
                  : '处理资料'}
              <Button
                type="button"
                variant="clear"
                color="default"
                size="icon"
                className="size-6 rounded-full"
                disabled={task.active}
                aria-label="移除工具，返回普通对话"
                onClick={() => task.setIntent('chat')}
              >
                <X className="size-3" aria-hidden="true" />
              </Button>
            </span>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {task.intent === 'browser' ? (
        <div className="space-y-1 px-1">
          <Label htmlFor="browser-start-url">起始公开 HTTPS 地址</Label>
          <input
            id="browser-start-url"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            aria-describedby="browser-start-help"
            className="along-control block min-h-9 w-full rounded-control border border-separator bg-background px-2 text-base focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
            placeholder="https://example.com/"
            disabled={task.active}
            value={task.browserUrl}
            onChange={(event) => task.setBrowserUrl(event.currentTarget.value)}
          />
          <p id="browser-start-help" className="text-sm text-secondary-foreground">
            只对本条消息开启独立浏览器。请在下方描述目标，不要在聊天中输入密码或验证码。
          </p>
        </div>
      ) : null}

      {task.intent === 'document' ? (
        <section
          className="space-y-3 pb-3"
          aria-label="资料范围"
          aria-busy={task.workspaceState === 'loading'}
        >
          <Label htmlFor="workspace" className="text-sm">
            选择已登记资料
          </Label>
          <Select
            items={[
              { value: '', label: '请选择资料范围' },
              ...task.workspaces.map((item) => ({
                value: item.workspace_id,
                label: item.label,
              })),
            ]}
            value={task.workspaceId}
            disabled={task.active || task.workspaceState !== 'ready'}
            onValueChange={(value) => {
              if (value !== null) task.setWorkspaceId(value);
            }}
          >
            <Select.Trigger id="workspace" className="w-full max-w-full" variant="glass">
              <Select.Value />
            </Select.Trigger>
            <Select.Content>
              <Select.Item value="">请选择资料范围</Select.Item>
              {task.workspaces.map((item) => (
                <Select.Item key={item.workspace_id} value={item.workspace_id}>
                  {item.label}
                </Select.Item>
              ))}
            </Select.Content>
          </Select>
          {task.workspaceState === 'loading' ? (
            <p role="status" className="along-feedback text-sm text-secondary-foreground">
              正在读取登记…
            </p>
          ) : null}
          {task.workspaceError ? <ErrorNotice message={task.workspaceError} /> : null}
          {task.workspaceState === 'ready' && !task.workspaces.length ? (
            <p className="text-sm text-secondary-foreground">
              没有可选登记，请查看账户中的本机维护说明。不能输入任意宿主路径。
            </p>
          ) : null}
          <details className="py-1 text-sm" data-testid="workspace-scope">
            <summary className="along-control min-h-8 max-lg:min-h-11 content-center hover:text-brand-ink">
              {workspace && task.workspaceState === 'ready'
                ? `${workspace.label} · 查看登记范围`
                : '资料登记与范围说明'}
            </summary>
            <div className="space-y-3 pb-3 pt-2">
              <p>
                只操作此登记的受管文件；若为副本，不直接修改未登记原件。委托范围内已授权的修改或创建会直接执行；范围外新增影响需先核对精确预览并一次授权后继续（授权不等于已保存）；历史或旧版文档批准仍需独立审阅并显式继续。
              </p>
              {workspace && task.workspaceState === 'ready' ? (
                <>
                  <ScopePaths title="可读取" paths={workspace.readable_paths} />
                  <ScopePaths title="可修改" paths={workspace.writable_paths} />
                  {workspace.output_directories?.length ? (
                    <>
                      <ScopePaths title="可创建文件的目录" paths={workspace.output_directories} />
                      <p className="text-secondary-foreground">
                        仅可创建新文件，不可覆盖已有名称或创建目录。
                      </p>
                    </>
                  ) : null}
                  {!workspace.writable_paths.length && !workspace.output_directories?.length ? (
                    <p>此资料登记当前为只读范围，可提出只读资料任务。</p>
                  ) : null}
                </>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="glass"
                  color="default"
                  disabled={task.workspaceState === 'loading'}
                  onClick={() => void task.readWorkspaces()}
                >
                  重新读取登记
                </Button>
                <Link
                  className="inline-flex min-h-8 max-lg:min-h-11 items-center text-brand-ink underline"
                  href="/account"
                >
                  账户与本机维护说明
                </Link>
              </div>
            </div>
          </details>
        </section>
      ) : null}

      {task.intent === 'reminder' && task.reminderAllowed ? (
        <p id="task-help" className="text-sm text-secondary-foreground">
          请包含日期、年份、时间与时区（或明确相对时长）。未指定时沿用已确认时区，不从浏览器猜测；本人委托内明确且具备资格的提醒会直接创建，存在缺口或重复时刻时再向你澄清。
        </p>
      ) : null}

      {task.ambiguousProposal ? (
        <fieldset className="space-y-2 p-3">
          <legend className="text-sm font-medium">此时刻出现两次，请选择</legend>
          <p className="text-sm">
            {task.ambiguousProposal.wall_time}（{task.ambiguousProposal.timezone_id}
            ）。选择本身不会创建提醒。
          </p>
          <Radio.Group<'first' | 'second' | ''>
            name="fold-choice"
            aria-label="选择重复时刻"
            value={task.foldChoice}
            onValueChange={task.setFoldChoice}
          >
            {task.ambiguousProposal.candidates.map((candidate) => (
              <Label className="min-h-8 max-lg:min-h-11 gap-3" key={candidate.fold_choice}>
                <Radio value={candidate.fold_choice} />
                {candidate.fold_choice === 'first' ? '第一次' : '第二次'}（偏移{' '}
                {candidate.offset_seconds > 0 ? '+' : ''}
                {candidate.offset_seconds} 秒）
              </Label>
            ))}
          </Radio.Group>
        </fieldset>
      ) : null}
    </div>
  );
}
