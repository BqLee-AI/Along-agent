// Closed event vocabulary: docs/design/07 §1 (S0 frozen, seven words).
export const EVENT_TYPES = [
  'created',
  'scheduled',
  'fired',
  'missed',
  'cancel_requested',
  'cancelled',
  'reconciliation_run',
] as const;
export { THREAD_EVENT_TYPES, ThreadEventSchema } from './thread-events';
export { AmbiguousTimeDetailsSchema } from './thread-events';
export { DELEGATION_THREAD_PROTOCOL_VERSION, DelegationThreadEventSchema } from './thread-events';
export type {
  ApprovalRequiredEvent,
  CardProposedEvent,
  MessageDeltaEvent,
  ThreadCancelledEvent,
  ThreadCompletedEvent,
  ThreadEvent,
  ThreadEventType,
  ThreadFailedEvent,
  ThreadStartedEvent,
} from './thread-events';

export type EventType = (typeof EVENT_TYPES)[number];
