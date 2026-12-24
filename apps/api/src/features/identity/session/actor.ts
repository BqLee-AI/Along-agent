export interface Actor {
  ownerId: string;
  sessionId: string | null;
  authKind?: 'session' | 'dev';
  displayName: string;
  timezoneId: string | null;
  avatar?: string | null;
}
