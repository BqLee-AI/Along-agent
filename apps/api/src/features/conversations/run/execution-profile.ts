// New skill authority is a separate execution profile. An old binary must not
// replay it as unrestricted, and its server-owned orphan scan must not claim it.
export type ActiveExecutionProfile = 'compact-memory/1' | 'compact-memory/skills/1';
export type RunLifecycle = 'request-bound' | 'server-owned' | 'server-owned-skills/1';

export function isActiveExecutionProfile(profile: unknown): profile is ActiveExecutionProfile {
  return profile === 'compact-memory/1' || profile === 'compact-memory/skills/1';
}

export function isServerOwnedLifecycle(lifecycle: unknown): boolean {
  return lifecycle === 'server-owned' || lifecycle === 'server-owned-skills/1';
}

// Internal claim capability is not a new public event or lifecycle vocabulary.
export function publicRunLifecycle(lifecycle: RunLifecycle | null | undefined) {
  return isServerOwnedLifecycle(lifecycle) ? 'server-owned' : 'request-bound';
}
