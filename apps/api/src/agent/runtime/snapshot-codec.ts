import { HarnessR3SnapshotSchema } from '../../platform/harness-contracts';

/** Validates active harness/v8 (version 4) approval and safe-point pause snapshots. */
export function decodeCurrentSnapshot(input: unknown) {
  return HarnessR3SnapshotSchema.parse(input);
}

export function decodePauseSnapshot(input: unknown) {
  return HarnessR3SnapshotSchema.parse(input);
}

export function decodeCompactSnapshot(input: unknown) {
  return HarnessR3SnapshotSchema.parse(input);
}
