import { useContext } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'motion/react';
import { Select } from '@lorelum/lumen-ui/components/select';
import {
  Cpu,
  CreditCard,
  FolderOpen,
  Laptop,
  MessagesSquare,
  Plug,
  Server,
  Sparkles,
  UserRound,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import WorkspaceLink from '@/shell/view/workspace-link';
import { WorkspaceNavigationContext } from '@/shell/viewmodel/workspace-navigation-context';
import { settingsGroups } from '../model/capabilities';

const icons: Record<string, LucideIcon> = {
  '/account': UserRound,
  '/billing': CreditCard,
  '/models': Cpu,
  '/materials': FolderOpen,
  '/skills': Sparkles,
  '/connectors': Plug,
  '/mcp': Server,
  '/channels': MessagesSquare,
  '/devices': Laptop,
};

const settingsOptions = settingsGroups.flatMap(({ items }) =>
  items.map(({ href, label }) => ({ value: href, label })),
);

export function SettingsCategoryPicker({ pathname }: { pathname: string }) {
  const router = useRouter();
  const workspaceHref = useContext(WorkspaceNavigationContext);
  const active = settingsGroups.some((group) => group.items.some((item) => item.href === pathname))
    ? pathname
    : '/account';

  return (
    <div className="min-w-0 flex-1 lg:hidden">
      <Select
        items={settingsOptions}
        value={active}
        onValueChange={(href) => {
          if (href) router.push(workspaceHref?.(href) ?? href, { scroll: false });
        }}
      >
        <Select.Trigger aria-label="设置类别" className="min-h-11 w-full text-base font-medium">
          <Select.Value />
        </Select.Trigger>
        <Select.Content>
          {settingsGroups.map((group) => (
            <Select.Group key={group.title}>
              <Select.Label>{group.title}</Select.Label>
              {group.items.map((item) => (
                <Select.Item key={item.href} value={item.href}>
                  {item.label}
                </Select.Item>
              ))}
            </Select.Group>
          ))}
        </Select.Content>
      </Select>
    </div>
  );
}

export function SettingsNav({ pathname }: { pathname: string }) {
  const reduced = useReducedContentMotion();
  return (
    <nav aria-label="设置" className="space-y-5">
      {settingsGroups.map((group) => (
        <section key={group.title} aria-label={group.title}>
          <h2 className="px-2.5 pb-1.5 text-xs font-medium text-muted-foreground">{group.title}</h2>
          <ul className="space-y-0.5">
            {group.items.map((item) => {
              const Icon = icons[item.href];
              const active = pathname === item.href;
              return (
                <li key={item.href}>
                  <WorkspaceLink
                    href={item.href}
                    scroll={false}
                    aria-current={active ? 'page' : undefined}
                    className={`along-control relative flex min-h-9 items-center gap-2.5 rounded-control px-2.5 py-1.5 text-[13px] leading-5 focus-visible:outline-2 focus-visible:outline-ring ${active ? 'font-semibold text-foreground' : 'text-secondary-foreground hover:bg-muted/75 hover:text-foreground'}`}
                  >
                    {active ? (
                      <motion.span
                        layoutId="along-settings-nav-pill"
                        transition={reduced ? instant : pillSpring}
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 rounded-control bg-(--along-selection)"
                      />
                    ) : null}
                    {Icon ? (
                      <Icon className="relative z-10 size-4 shrink-0" aria-hidden="true" />
                    ) : null}
                    <span className="relative z-10">{item.label}</span>
                  </WorkspaceLink>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </nav>
  );
}
