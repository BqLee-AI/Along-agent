export {
  appendDesktopActionEvent,
  appendDesktopActionEventTx,
  listDesktopActionEvents,
  sanitizeDesktopAuditSummary,
  type AppendDesktopEventInput,
} from './audit.js';
export {
  authenticateDesktopToken,
  createDesktopDevice,
  hashDesktopToken,
  isDesktopDeviceActive,
  isDesktopTokenFormat,
  issueDesktopToken,
  listDesktopDevices,
  revokeDesktopDevice,
  updateDesktopDeviceSeen,
  type AuthenticatedDesktopDevice,
  type DesktopTokenAuthenticator,
} from './devices.js';
export {
  createDesktopAgentHub,
  type AcquireLeaseResult,
  type DesktopAgentHub,
  type DesktopLeaseInfo,
  type DesktopLiveTransport,
  type DispatchCommandResult,
} from './hub.js';
export {
  DESKTOP_AGENT_WS_PATH,
  handleDesktopAgentWsUpgrade,
  type DesktopWsUpgradeDeps,
} from './ws-upgrade.js';
export {
  claimDesktopApprovalRelease,
  computeDesktopApprovalHash,
  decideDesktopApproval,
  endDesktopRunSession,
  ensureDesktopTurnSession,
  evaluateDesktopActionRisk,
  listDesktopSessions,
  markDesktopSessionHumanTakeover,
  readDesktopApprovalDecision,
  saveDesktopApprovalInTx,
  toDesktopActionPayload,
  type ActiveDesktopSession,
  type ClaimedDesktopRelease,
  type DesktopRiskAssessment,
} from './sessions.js';
