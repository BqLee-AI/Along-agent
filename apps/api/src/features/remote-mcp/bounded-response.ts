// Buffer each wire response within a strict byte ceiling before handing bytes to the SDK
// so an early SSE event cannot hide oversized trailing response data.
export async function boundedCumulativeResponse(
  response: Response,
  signal: AbortSignal,
  budget: { remaining: number },
  onOverflow: () => never,
): Promise<Response> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > budget.remaining) {
    void response.body?.cancel().catch(() => {});
    onOverflow();
  }
  const reader = response.body?.getReader();
  if (!reader) return response;
  const cancel = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      budget.remaining -= next.value.byteLength;
      if (budget.remaining < 0) onOverflow();
      if (next.value.byteLength) chunks.push(next.value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (index === chunks.length) controller.close();
          else controller.enqueue(chunks[index++]!);
        },
      },
      { highWaterMark: 0 },
    ),
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    },
  );
}

export function boundedResponse(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
  onOverflow: () => never,
): Promise<Response> {
  return boundedCumulativeResponse(response, signal, { remaining: maxBytes }, onOverflow);
}
