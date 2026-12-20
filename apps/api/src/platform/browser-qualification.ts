import { postBrowserRunner } from './browser-runner-client.js';
import type { RunnerScope } from './browser-runner-auth.js';

// Probe the selected runner without creating a user session or visiting any site.
export async function interactiveBrowserQualified(scope: RunnerScope): Promise<boolean> {
  try {
    const reply = await postBrowserRunner(
      '/interactive',
      { op: 'qualify' },
      AbortSignal.timeout(3_000),
      scope,
    );
    const result = await reply.json();
    return (
      reply.ok &&
      typeof result === 'object' &&
      result !== null &&
      'qualified' in result &&
      result.qualified === true
    );
  } catch {
    return false;
  }
}
