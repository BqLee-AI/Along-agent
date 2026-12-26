export const capabilities = {
  journal: {
    title: '日记',
    boundary: '暂不能保存日记。',
    related: [],
  },
  devices: {
    title: '设备',
    boundary: '暂无该功能。',
    related: [],
  },
  todos: {
    title: '待办',
    boundary: '需要定时提醒？请前往「提醒」。',
    related: [{ href: '/tasks', label: '查看提醒' }],
  },
} as const;
export type Capability = keyof typeof capabilities;

export const settingsGroups = [
  {
    title: '通用',
    items: [
      { href: '/account', label: '账户' },
      { href: '/billing', label: '套餐与用量' },
      { href: '/models', label: '模型' },
      { href: '/materials', label: '资料' },
    ],
  },
  {
    title: '扩展',
    items: [
      { href: '/skills', label: '技能' },
      { href: '/connectors', label: '连接应用' },
      { href: '/mcp', label: 'MCP 服务' },
      { href: '/channels', label: '聊天工具' },
      { href: '/devices', label: '设备' },
    ],
  },
] as const;

const settingsPaths: readonly string[] = settingsGroups.flatMap((group) =>
  group.items.map((item) => item.href),
);

export function isSettingsPath(pathname: string): boolean {
  return pathname === '/settings' || settingsPaths.includes(pathname);
}
