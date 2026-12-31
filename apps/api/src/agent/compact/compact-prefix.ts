/** Split at the latest user turn only if the uncovered prefix has an earlier user turn.
 * The input is already ordered by (created_at, id); 0 leaves it all verbatim.
 */
export function compactPrefixEnd(messages: readonly { role: 'user' | 'assistant' }[]): number {
  let latestUserIndex: number | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== 'user') continue;
    if (latestUserIndex !== undefined) return latestUserIndex;
    latestUserIndex = i;
  }
  return 0;
}
