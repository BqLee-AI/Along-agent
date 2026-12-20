import { AsyncLocalStorage } from 'node:async_hooks';

type OwnerScope = { ownerId: string | undefined };
const owners = new AsyncLocalStorage<OwnerScope>();

export function runWithDbOwner<T>(ownerId: string | undefined, fn: () => T): T {
  return owners.run({ ownerId }, fn);
}

export function getDbOwner(): string | undefined {
  return owners.getStore()?.ownerId;
}

/** This clears inherited context, not PostgreSQL permissions. Only a worker role bypasses RLS. */
export function runWithoutDbOwner<T>(fn: () => T): T {
  return owners.exit(fn);
}

// Elysia resolves the actor lazily, sometimes inside the handler. Its caller's await
// continuation already exists by then, so bind to a fresh request cell, not enterWith().
export function bindRequestDbOwner(ownerId: string): void {
  const scope = owners.getStore();
  if (!scope) return;
  if (scope.ownerId !== undefined && scope.ownerId !== ownerId) {
    throw new Error('Database owner changed during request');
  }
  scope.ownerId = ownerId;
}
