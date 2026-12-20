import { createHash } from 'node:crypto';
import { runnerHeaders, type RunnerScope } from './browser-runner-auth.js';

type RunnerPath = '/interactive' | '/read' | '/download';
type Endpoint = { origin: string; unix?: string };

type Route = (key: string) => Endpoint;

function networkRoute(config: string): Route | null {
  const pods = new Map<string, Endpoint>();
  for (const item of config.split(',')) {
    const match = /^([\w.-]+)=(https?:\/\/[^/?#@\s\\]+)\/?$/iu.exec(item.trim());
    if (!match || pods.has(match[1]!)) return null;
    const parsed = URL.parse(match[2]!);
    if (!parsed) return null;
    pods.set(match[1]!, { origin: parsed.origin });
  }
  const first = pods.values().next().value!;
  if (pods.size === 1) return () => first;
  // Rendezvous hashing is independent of list order across API replicas.
  return (key) => {
    let best = '';
    let selected = first;
    for (const [id, pod] of pods) {
      const score = createHash('sha256').update(`${key}\n${id}`).digest('hex');
      if (score > best) {
        best = score;
        selected = pod;
      }
    }
    return selected;
  };
}

let cached: { config: string; route: Route | null } | undefined;

function runnerRoute(): Route | null {
  const instances = process.env.BROWSER_RUNNER_INSTANCES?.trim();
  const url = process.env.BROWSER_RUNNER_URL?.trim();
  if (!instances && !url) {
    const unix = process.env.BROWSER_RUNNER_SOCKET;
    return unix ? () => ({ origin: 'http://browser-runner', unix }) : null;
  }
  // A malformed network configuration must never fall back to another pod
  // or to an unsigned local socket, even for cancellation and close.
  if (!process.env.BROWSER_RUNNER_AUTH_SECRET?.trim() || (instances && url) || url?.includes(','))
    return null;
  const config = instances || `default=${url}`;
  if (config !== cached?.config) cached = { config, route: networkRoute(config) };
  return cached.route;
}

export function browserRunnerConfigured() {
  return runnerRoute() !== null;
}

export function postBrowserRunner(
  path: RunnerPath,
  input: object,
  signal: AbortSignal,
  scope: RunnerScope,
) {
  const target = runnerRoute()?.(scope.runId ?? scope.ownerId);
  if (!target) throw new Error('Browser runner unavailable');
  const body = JSON.stringify(input);
  const secret = process.env.BROWSER_RUNNER_AUTH_SECRET;
  return fetch(`${target.origin}${path}`, {
    ...(target.unix && { unix: target.unix }),
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(secret && runnerHeaders(secret, path, body, scope)),
    },
    body,
    redirect: 'error',
    signal,
  });
}
