export { readOfficeBoundary } from './boundary.js';
export { countFeishuLearningRoots } from './learning/roots.js';
export { rotateOfficeCredentials } from './rotation.js';
export {
  loadFeishuConfiguration,
  readActiveFeishuConnection,
} from './feishu/connections/legacy.js';
export { suppliedFeishuDocxUrl } from './feishu/docx/read.js';
export { openFeishuObservation } from './feishu/observations/credentials.js';
export {
  loadFeishuBotDocxConfiguration,
  readFeishuBotObservationKey,
} from './feishu/docx/config.js';
export {
  feishuBotDocxGrantSchema,
  freezeFeishuBotDocxGrant,
  matchFeishuBotDocxGrant,
  type FeishuBotDocxGrant,
} from './feishu/docx/grant.js';
export { readFeishuBotDocx } from './feishu/docx/read-bot.js';
export {
  sealFeishuBotObservation,
  openFeishuBotObservation,
} from './feishu/observations/credentials.js';
export {
  createOfficeLearning,
  eligibleLocalOfficeEvidence,
  readConnectedOfficePurposes,
  verifyLocalOfficeEvidence,
} from './learning/public.js';
export type {
  EvidenceEligibility,
  EvidenceRef,
  OfficeEvidence,
  OfficeKind,
  OfficeLearning,
  OfficeLearningConfig,
  StandingOfficeProof,
  StandingOfficeSource,
} from './learning/public.js';
export {
  createOfficeWriteService,
  officeWritePath,
  type OfficeWriteService,
} from './write/index.js';
export {
  createFeishuWriteClient,
  FeishuWriteError,
  loadWriteConfig,
  writeScopes,
  type FeishuWriteClient,
  type WriteTransport,
} from './write/feishu-write.js';
export {
  assertCalendarWriteGrant,
  createOfficeWriteGrantStore,
  hasActiveCalendarWriteGrant,
  LocalWriteAccessChanged,
  readActiveCalendarWriteGrant,
  type ActiveCalendarWriteGrantOption,
  type OfficeWriteGrantStore,
} from './write/grants.js';
export {
  createFeishuCalendarWriteCapability,
  createFeishuDocWriteCapability,
  parseDocWriteTarget,
} from './write/adapters.js';
