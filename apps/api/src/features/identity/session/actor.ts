export interface Actor {
  ownerId: string;
  sessionId: string | null;
  extensionTokenId?: string | null;
  authKind?: 'session' | 'extension_token' | 'dev';
  displayName: string;
  timezoneId: string | null;
  avatar?: string | null;
}
