export {
  backgroundPauseGate,
  backgroundRunningSql,
  BackgroundPausedError,
  isBackgroundOpportunitySkipped,
  requireBackgroundRunning,
  type BackgroundPauseGate,
} from './pause-gate.js';
export type { ActivityQuery, ActivityProjection } from './activity-projection.js';
export type { ActivityEntry, ActivityStatus, BackgroundPauseState } from '@along/contracts';
