export {
  EmailProviderError,
  type EmailConnectionTarget,
  type EmailFailureCode,
  type EmailFolderInfo,
  type EmailFolderReadResult,
  type EmailMessageSummary,
  type EmailOperationOptions,
  type EmailProviderKind,
  type EmailReadGuard,
  type EmailReadProvider,
  type EmailTlsMode,
} from './provider.js';
export {
  emailCredentialKey,
  normalizeEmailAddressIdentity,
  openEmailCredential,
  sealEmailCredential,
  type EmailCredentialBinding,
} from './crypto.js';
export {
  decodeImapUtf7,
  decodeMimeHeader,
  extractPlainTextBody,
  parseHeaderValues,
  parseImapInternalDate,
  parseMessageIdHeader,
  parseMessageIdListHeader,
} from './imap/decode.js';
export {
  extractAcceptedEmailFolderRefs,
  isEmailObservationFolder,
  resolveEmailReplyCorrelation,
  type AcceptedEmailFolderRef,
  type EmailCorrelationResolution,
  type EmailMessageEvidence,
} from './correlation.js';
export {
  createEmailProactiveAccess,
  type EmailProactiveAccess,
  type ProactiveEmailEvidence,
  type ProactiveEmailRef,
} from './proactive.js';
export { assertReadOnlyImapCommand, createImapReadProvider } from './imap/client.js';
export {
  normalizeImapHost,
  productionImapTransport,
  resolveAndValidateImapHost,
  type ImapTransport,
} from './transport.js';
export {
  countEmailConnections,
  createEmailConnectorService,
  type CreateEmailConnectionInput,
  type EmailActor,
  type EmailConnectionView,
  type EmailConnectorService,
  type EmailFolderView,
  type ProbeEmailInput,
  type UpdateEmailConnectionInput,
} from './service.js';
export {
  checkEmailObservationGrant,
  indexEmailReadScope,
  createStandingEmailAccess,
  lockLocalEmailFolderGrant,
  type EmailSearchReadFolderMeta,
  type EmailSearchReadInput,
  type EmailSearchReadMessageItem,
  type EmailSearchReadResult,
  type EmailSourceOption,
  type FrozenEmailReadScopeEntry,
  type StandingEmailAccess,
  type StandingEmailChoice,
  type StandingEmailMessageSegment,
  type StandingEmailProof,
  type StandingEmailSource,
} from './standing.js';
export {
  readEmailBoundary,
  type EmailBoundaryConnection,
  type EmailBoundarySummary,
} from './boundary.js';
export {
  rotateEmailCredentials,
  rotateEmailReadCredentials,
  rotateEmailWriteCredentials,
} from './rotation.js';
export {
  emailCredentialKey as emailWriteCredentialKey,
  openEmailWriteCredential,
  sealEmailWriteCredential,
  type EmailWriteCredentialBinding,
} from './crypto.js';
export {
  buildFrozenRfc5322Message,
  extractUpstreamSmtpReceiptId,
  isVerifiableSmtpQueueId,
  probeSmtpConnection,
  sendFrozenSmtpEmailOnce,
  type FrozenSmtpMessage,
  type SmtpConnectionTarget,
  type SmtpSendOutcome,
} from './smtp/client.js';
export {
  normalizeSmtpHost,
  productionSmtpTransport,
  resolveAndValidateSmtpHost,
  type ResolvedSmtpDestination,
  type SmtpTransport,
} from './transport.js';
export {
  assertEmailWriteGrant,
  createEmailWriteService,
  hasActiveEmailWriteGrant,
  listActiveEmailWriteGrants,
  type ActiveEmailWriteGrantOption,
  type EmailWriteService,
  type ProbeEmailWriteInput,
  type UpsertEmailWriteInput,
} from './smtp/service.js';
export { createEmailSendActionCapability } from './smtp/action-adapter.js';
