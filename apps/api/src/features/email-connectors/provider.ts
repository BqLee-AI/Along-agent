export type EmailProviderKind = 'imap';
export type EmailTlsMode = 'imaps' | 'starttls';

export type EmailFailureCode =
  | 'invalid_config'
  | 'blocked_address'
  | 'timeout'
  | 'tls'
  | 'authentication'
  | 'folder_unavailable'
  | 'connection'
  | 'protocol'
  | 'write_forbidden';

export class EmailProviderError extends Error {
  constructor(
    readonly code: EmailFailureCode,
    message: string,
  ) {
    super(message);
    this.name = 'EmailProviderError';
  }
}

export interface EmailConnectionTarget {
  providerKind: EmailProviderKind;
  emailAddress: string;
  imapHost: string;
  imapPort: number;
  tlsMode: EmailTlsMode;
  password: string;
}

export interface EmailFolderInfo {
  name: string;
  displayName: string;
  delimiter: string | null;
  selectable: boolean;
}

export type EmailHeaderStatus = 'valid' | 'missing' | 'ambiguous';

export interface EmailMessageSummary {
  folder: string;
  uid: number;
  messageId: string | null;
  inReplyTo?: string[];
  references?: string[];
  headerStatus?: EmailHeaderStatus;
  from: string;
  subject: string;
  date: string | null;
  internalDate: string | null;
  flags: string[];
  textExcerpt: string;
  truncated: boolean;
}

export interface EmailFolderReadResult {
  folder: string;
  displayName: string;
  uidValidity: number | null;
  totalMatched: number;
  returnedCount: number;
  truncatedByLimit: boolean;
  messages: EmailMessageSummary[];
}

export type EmailReadGuard = () => Promise<void>;

export interface EmailOperationOptions {
  signal?: AbortSignal;
  /** Re-checked before dialing, before LOGIN, and before each folder EXAMINE / FETCH. */
  assertPermitted?: EmailReadGuard;
}

/** Provider-agnostic read-only email boundary; leaves room for future OAuth providers without exposing any write API. */
export interface EmailReadProvider {
  readonly kind: EmailProviderKind;
  probeAndListFolders(
    target: EmailConnectionTarget,
    options?: EmailOperationOptions,
  ): Promise<{ folders: EmailFolderInfo[] }>;
  readFolders(
    target: EmailConnectionTarget,
    options: {
      folders: readonly { name: string; displayName: string }[];
      lookbackDays: number;
      maxMessages: number;
      now?: Date;
      signal?: AbortSignal;
      assertPermitted?: EmailReadGuard;
      /** Optional pre-FETCH re-check returning narrowed { lookbackDays, maxMessages } bounds. */
      resolveReadBounds?: () => Promise<{ lookbackDays: number; maxMessages: number }>;
    },
  ): Promise<{ results: EmailFolderReadResult[] }>;
  verifyFoldersAccessible(
    target: EmailConnectionTarget,
    folders: readonly string[],
    options?: EmailOperationOptions & {
      expectedUidValidity?: Readonly<Record<string, number | null>>;
    },
  ): Promise<{ uidValidities: Record<string, number | null> }>;
}
