import type { WorkspaceConflictResult } from '@along/contracts';

interface PublicationTarget {
  path: string;
  exact_new_content: string;
  new_version: string;
}

export interface WorkspaceCreateTarget extends PublicationTarget {
  output_directory: string;
  directory_identity: string;
}

export interface WorkspaceReplaceTarget extends PublicationTarget {
  base_version: string;
}

export type WorkspaceCreatePublicationResult =
  | { kind: 'applied'; version: string; byte_length: number; file_identity: string }
  | { kind: 'conflict'; reason: 'already_exists'; zero_write: true }
  | { kind: 'failed'; reason: 'unavailable'; zero_write: true };

export type WorkspacePublicationResult =
  | { kind: 'applied'; version: string; byte_length: number }
  | {
      kind: 'conflict';
      actual_version: string | null;
      reason: WorkspaceConflictResult['reason'];
      zero_write: true;
    };
