// A configured socket may belong to a stopped or legacy runner. Probe the
// sandbox and egress without creating a user session or visiting any site.
export async function interactiveBrowserQualified(): Promise<boolean> {
  const unix = process.env.BROWSER_RUNNER_SOCKET;
  if (!unix) return false;
  try {
    const reply = await fetch('http://browser-runner/interactive', {
      unix,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"op":"qualify"}',
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    });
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
