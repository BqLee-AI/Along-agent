import {
  HarnessPauseSnapshotSchema,
  HarnessSnapshotSchema,
  HarnessR3SnapshotSchema,
  HistoricalHarnessSnapshotSchema,
} from '@along/contracts';

export function decodeCurrentSnapshot(input: unknown) {
  const version =
    input && typeof input === 'object' && 'version' in input ? input.version : undefined;
  return version === 4 ? HarnessR3SnapshotSchema.parse(input) : HarnessSnapshotSchema.parse(input);
}

/** Validates persisted safe-point pause snapshots (v3 on harness/v7, v4 on harness/v8). */
export function decodePauseSnapshot(input: unknown) {
  const version =
    input && typeof input === 'object' && 'version' in input ? input.version : undefined;
  return version === 4
    ? HarnessR3SnapshotSchema.parse(input)
    : HarnessPauseSnapshotSchema.parse(input);
}

export function decodeHistoricalSnapshot(input: unknown) {
  return HistoricalHarnessSnapshotSchema.parse(input);
}

export function decodeCompactSnapshot(input: unknown) {
  return HarnessR3SnapshotSchema.parse(input);
}
