import {
  Aperture,
  Bot,
  Compass,
  Layers3,
  Terminal,
  UserRound,
  type LucideIcon,
} from 'lucide-react';

const avatarStyles = [
  { Icon: Bot, color: 'bg-slate-200 text-slate-700' },
  { Icon: Layers3, color: 'bg-teal-100 text-teal-800' },
  { Icon: Terminal, color: 'bg-amber-100 text-amber-900' },
  { Icon: Compass, color: 'bg-emerald-100 text-emerald-800' },
  { Icon: Aperture, color: 'bg-sky-100 text-sky-900' },
] as const;

export function UserAvatar({
  avatar,
  className,
}: {
  avatar?: string | null | undefined;
  className: string;
}) {
  return avatar ? (
    <img src={avatar} alt="" className={`shrink-0 rounded-control object-cover ${className}`} />
  ) : (
    <span
      aria-hidden="true"
      className={`grid shrink-0 place-items-center rounded-control bg-muted text-muted-foreground ${className}`}
    >
      <UserRound className="size-[58%]" strokeWidth={1.7} />
    </span>
  );
}

export function BotAvatar({
  id,
  avatar,
  className,
}: {
  id: string;
  avatar?: string | undefined;
  className: string;
}) {
  if (avatar) {
    return (
      <img src={avatar} alt="" className={`shrink-0 rounded-control object-cover ${className}`} />
    );
  }
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (Math.imul(31, hash) + id.charCodeAt(i)) >>> 0;
  }
  const { Icon, color } = avatarStyles[hash % avatarStyles.length]!;
  return (
    <span
      aria-hidden="true"
      className={`grid shrink-0 place-items-center rounded-control ${color} ${className}`}
    >
      <Icon className="size-[58%]" strokeWidth={1.7} />
    </span>
  );
}

export function SectionIcon({ icon: Icon, className }: { icon: LucideIcon; className: string }) {
  return (
    <span
      aria-hidden="true"
      className={`grid shrink-0 place-items-center rounded-control bg-(--along-selection) text-brand-ink ${className}`}
    >
      <Icon className="size-1/2" strokeWidth={1.7} />
    </span>
  );
}

export function WorkspaceEmpty({ icon, title }: { icon: LucideIcon; title: string }) {
  return (
    <div className="along-feedback flex items-center gap-3 rounded-lg border border-separator bg-(--surface) p-4">
      <SectionIcon icon={icon} className="size-9" />
      <p className="text-sm text-secondary-foreground">{title}</p>
    </div>
  );
}
