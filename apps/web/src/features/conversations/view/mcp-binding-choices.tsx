'use client';

import { AlertTriangle, ArrowUpRight, RefreshCw, Server, Trash2 } from 'lucide-react';
import { REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT, type PersonalBotMcpBinding } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { currentMcpSnapshot, readMcpServers } from '@/features/capabilities/model/remote-mcp';
import { useHistoryPage } from '@/shared/http/use-page';
import { ErrorNotice } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';

export function McpBindingChoices({
  bindings,
  onChange,
}: {
  bindings: PersonalBotMcpBinding[];
  onChange: (bindings: PersonalBotMcpBinding[]) => void;
}) {
  const catalog = useHistoryPage('bot-mcp-choices', readMcpServers);
  const count = bindings.reduce((sum, binding) => sum + binding.allowed_tools.length, 0);
  const remove = (id: string) => onChange(bindings.filter((binding) => binding.server_id !== id));
  const stale = bindings.filter((binding) => {
    const server = catalog.state.items.find((item) => item.id === binding.server_id);
    const snapshot = server && currentMcpSnapshot(server);
    return (
      !snapshot ||
      binding.catalog_revision !== snapshot.catalog_revision ||
      binding.allowed_tools.some(
        (name) => !snapshot.tools.some((tool) => tool.selectable && tool.original_name === name),
      )
    );
  });
  const activeServers = catalog.state.items.filter((server) => {
    const snapshot = currentMcpSnapshot(server);
    return Boolean(snapshot && !stale.some((binding) => binding.server_id === server.id));
  });

  return (
    <div className="space-y-2.5 px-1 py-0.5 text-sm">
      {/* Compact header bar: quota + single icon refresh + link to /mcp */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <span className="text-xs text-muted-foreground tabular-nums">
          已选 {count} / {REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT} 个只读工具
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="clear"
            color="default"
            size="icon"
            disabled={catalog.state.reading}
            onClick={() => void catalog.read(true)}
            aria-label="刷新 MCP 目录"
            title="刷新目录"
            className="along-control size-7 rounded-lg text-muted-foreground hover:text-foreground"
          >
            <RefreshCw
              className={`size-3.5 ${catalog.state.reading ? 'along-spinner' : ''}`}
              aria-hidden="true"
            />
          </Button>
          <Link
            href="/mcp"
            className="along-control inline-flex h-7 items-center gap-1 rounded-lg border border-separator/80 bg-surface/80 px-2.5 text-xs font-medium text-brand-ink hover:border-brand/40 hover:bg-(--along-selection)/50"
          >
            管理 MCP 服务
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </Link>
        </div>
      </div>

      {catalog.state.error ? <ErrorNotice message={catalog.state.error} /> : null}

      {!catalog.state.loaded && catalog.state.reading ? (
        <div
          role="status"
          aria-label="正在加载 MCP 目录"
          className="along-pulse space-y-2 rounded-xl border border-separator/70 bg-muted/25 p-3"
        >
          <div className="h-3.5 w-36 rounded-md bg-muted/70" />
          <div className="h-3 w-52 rounded-md bg-muted/50" />
        </div>
      ) : null}

      {stale.map((binding) => {
        const displayName =
          catalog.state.items.find((item) => item.id === binding.server_id)?.display_name ??
          binding.server_id;
        return (
          <div
            key={binding.server_id}
            className="along-pop-in space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/8 p-3 text-xs [overflow-wrap:anywhere]"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <AlertTriangle
                  className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                  aria-hidden="true"
                />
                <span className="truncate font-medium text-foreground">
                  {displayName} · 目录 v{binding.catalog_revision}{' '}
                  {catalog.state.loaded && !catalog.state.error ? '已失效' : '待确认'}
                </span>
              </div>
              <Button
                type="button"
                variant="clear"
                color="danger"
                size="sm"
                onClick={() => remove(binding.server_id)}
                className="along-control h-7 gap-1 rounded-lg! px-2! text-xs"
              >
                <Trash2 className="size-3" aria-hidden="true" />
                移除绑定
              </Button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {binding.allowed_tools.map((name) => (
                <span
                  key={name}
                  className="rounded-md bg-muted/75 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                >
                  {name}
                </span>
              ))}
            </div>
          </div>
        );
      })}

      {activeServers.map((server) => {
        const snapshot = currentMcpSnapshot(server);
        if (!snapshot) return null;
        const binding = bindings.find((item) => item.server_id === server.id);
        const selected = binding?.allowed_tools ?? [];
        return (
          <fieldset key={server.id} className="along-record-list overflow-hidden rounded-xl!">
            <div className="flex items-center justify-between gap-2 border-b border-separator/70 bg-muted/25 px-3 py-2">
              <legend className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                <Server className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
                <span className="truncate">{server.display_name}</span>
              </legend>
              <span className="shrink-0 rounded-md bg-(--along-selection)/75 px-1.5 py-0.5 text-[10.5px] font-medium text-brand-ink">
                v{snapshot.catalog_revision}
              </span>
            </div>
            <div className="space-y-0.5 p-1.5">
              {snapshot.tools.map((tool) => {
                const checked = selected.includes(tool.original_name);
                const disabled = Boolean(
                  catalog.state.reading ||
                  catalog.state.error ||
                  !tool.selectable ||
                  (!checked && count >= REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT),
                );
                const toggleTool = (nextChecked: boolean) => {
                  const next = nextChecked
                    ? [...selected, tool.original_name]
                    : selected.filter((name) => name !== tool.original_name);
                  // Never silently adopt a different catalog revision; stale grants must first be removed.
                  const rest = bindings.filter((item) => item.server_id !== server.id);
                  onChange(
                    next.length
                      ? [
                          ...rest,
                          {
                            server_id: server.id,
                            catalog_revision: snapshot.catalog_revision,
                            allowed_tools: next,
                          },
                        ]
                      : rest,
                  );
                };
                return (
                  <label
                    key={tool.original_name}
                    className={`along-control flex min-h-9 items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-xs transition-colors [overflow-wrap:anywhere] ${
                      disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer'
                    } ${checked ? 'bg-(--along-selection)/45 text-foreground' : 'hover:bg-muted/60'}`}
                  >
                    <Checkbox
                      className="mt-0.5 shrink-0"
                      checked={checked}
                      disabled={disabled}
                      onCheckedChange={(next) => toggleTool(Boolean(next))}
                    />
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="block font-mono font-medium text-foreground">
                        {tool.original_name}
                      </span>
                      {tool.description ? (
                        <span className="block line-clamp-1 text-[11px] text-muted-foreground">
                          {tool.description}
                        </span>
                      ) : null}
                      {!tool.selectable && tool.unselectable_reasons.length > 0 ? (
                        <span className="block text-[11px] text-amber-600 dark:text-amber-400">
                          不可选：{tool.unselectable_reasons.join('、')}
                        </span>
                      ) : null}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        );
      })}

      {catalog.state.loaded && !activeServers.length && !stale.length && !catalog.state.error ? (
        <div className="rounded-xl border border-dashed border-separator/80 px-3.5 py-4 text-center text-xs text-muted-foreground">
          暂无已同步的 MCP 服务，前往{' '}
          <Link href="/mcp" className="font-medium text-brand-ink underline underline-offset-4">
            MCP 服务
          </Link>{' '}
          添加并同步后即可勾选。
        </div>
      ) : null}
    </div>
  );
}
