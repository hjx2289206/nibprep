import { AsyncLocalStorage } from 'node:async_hooks';

const identity = new AsyncLocalStorage<string>();

export function runAsUser<T>(userId: string, fn: () => T): T {
  if (!userId) throw new Error('Missing user identity');
  return identity.run(userId, fn);
}

export function currentUserId(): string {
  const userId = identity.getStore();
  if (!userId) throw new Error('Authentication required');
  return userId;
}
