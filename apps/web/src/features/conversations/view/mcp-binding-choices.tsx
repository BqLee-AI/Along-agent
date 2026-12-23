'use client';

import { REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT, type PersonalBotMcpBinding } from '@along/contracts';
import { currentMcpSnapshot, readMcpServers } from '@/features/capabilities/model/remote-mcp';
import { useHistoryPage } from '@/shared/http/use-page';
import { ReadControls } from '@/shared/ui/read-controls';
import { Button } from '@lorelum/lumen-ui/components/button';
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
  return (
    <div className="space-y-3 px-2 py-1 text-sm">
      <p className="text-xs text-muted-foreground">
        远程 MCP · {count} / {REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT}{' '}
        个工具。仅可选择当前已同步目录中的只读工具。服务可能接收 Bot
        的输入数据；只连接你信任的服务，服务端仍会执行权限与预算检查。
      </p>
      <Link href="/connectors?app=mcp" className="text-brand-ink underline">
        管理 MCP 服务
      </Link>
      {stale.map((binding) => (
        <div
          key={binding.server_id}
          className="space-y-2 rounded-xl border border-separator p-3 [overflow-wrap:anywhere]"
        >
          <p>
            {catalog.state.items.find((item) => item.id === binding.server_id)?.display_name ??
              binding.server_id}{' '}
            · 版本 {binding.catalog_revision} ·{' '}
            {catalog.state.loaded && !catalog.state.error ? '已失效' : '尚未确认'}
          </p>
          <ul className="text-xs text-muted-foreground">
            {binding.allowed_tools.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
          <Button
            type="button"
            variant="glass"
            color="default"
            onClick={() => remove(binding.server_id)}
          >
            移除绑定
          </Button>
        </div>
      ))}
      {catalog.state.items.map((server) => {
        const snapshot = currentMcpSnapshot(server);
        if (!snapshot || stale.some((binding) => binding.server_id === server.id)) return null;
        const binding = bindings.find((item) => item.server_id === server.id);
        const selected = binding?.allowed_tools ?? [];
        return (
          <fieldset key={server.id} className="space-y-2 rounded-xl border border-separator p-3">
            <legend className="px-1 font-medium">
              {server.display_name} · 目录 v{snapshot.catalog_revision}
            </legend>
            {snapshot.tools.map((tool) => (
              <label
                key={tool.original_name}
                className="flex items-start gap-2 [overflow-wrap:anywhere]"
              >
                <input
                  type="checkbox"
                  checked={selected.includes(tool.original_name)}
                  disabled={Boolean(
                    catalog.state.reading ||
                    catalog.state.error ||
                    !tool.selectable ||
                    (!selected.includes(tool.original_name) &&
                      count >= REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT),
                  )}
                  onChange={(event) => {
                    const next = event.currentTarget.checked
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
                  }}
                />
                <span>
                  {tool.original_name}
                  <small className="block text-muted-foreground">
                    {tool.model_name ?? '无模型工具名'}
                    {tool.selectable ? '' : ` · 不可选：${tool.unselectable_reasons.join(', ')}`}
                  </small>
                </span>
              </label>
            ))}
          </fieldset>
        );
      })}
      {catalog.state.loaded && !catalog.state.items.some(currentMcpSnapshot) && !stale.length ? (
        <p className="text-xs text-muted-foreground">暂无已同步并启用的 MCP 服务。</p>
      ) : null}
      <ReadControls state={catalog.state} read={catalog.read} label="MCP 服务" compact />
      <Button type="button" variant="glass" color="default" onClick={() => void catalog.read(true)}>
        刷新 MCP 目录
      </Button>
    </div>
  );
}
