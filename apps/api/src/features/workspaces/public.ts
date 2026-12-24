export {
  validateWorkspaceGrant,
  isWorkspaceOutputDirectory,
  getWorkspaceMcpConfiguration,
  isWorkspaceReadableDirectory,
  isWorkspaceReadablePath,
  getWorkspaceGrant,
  resolveWorkspaceGrants,
  getWorkspaceAccountStatus,
  readWorkspaceBoundary,
  listWorkspaces,
  loadWorkspaceRegistry,
  configureWorkspaceRegistry,
} from './registry/service.js';
export {
  hashBytes,
  strictUtf8,
  utf8Bytes,
  canonicalWorkspaceFilename,
  canonicalRelativePath,
  WorkspaceDeniedError,
} from './registry/path-policy.js';
export type { WorkspaceRegistration, RegistryLoadReport } from './registry/service.js';
export {
  getWorkspaceOutputIdentity,
  canOpenWorkspaceFile,
  readWorkspaceFile,
  readWorkspaceBytes,
  listWorkspaceFiles,
  searchWorkspaceFiles,
} from './read/files.js';
export {
  compileWorkspaceEdit,
  applyWorkspaceReplace,
  publishWorkspaceReplace,
} from './write/replace.js';
export type { ApprovedWorkspaceTarget, WorkspaceEditChange } from './write/replace.js';
export { publishWorkspaceCreate } from './write/create.js';
export { workspaceBackend, type WorkspaceBackend } from './backend.js';
export {
  isCloudGrant,
  cloudEnabled,
  countCloudWorkspaces,
  assertCloudGrant,
  assertCurrentWorkspaceGrant,
  cloudGrant,
  cloudDirectoryIdentity,
  listAvailableWorkspaces,
  resolveAvailableWorkspaceGrants,
  lockCurrentWorkspaceGrant,
  validateCurrentWorkspaceGrant,
  currentReadableWorkspaceLabel,
  resolveCurrentFrozenWorkspaceGrant,
  isCurrentWorkspaceWritablePath,
  readCurrentWorkspaceBoundary,
} from './cloud/grant.js';
export { findCloudFile, verifiedCloudBytes } from './cloud/files.js';
export { WORKSPACE_MAX_RESULT_BYTES, directChild } from './read/result.js';
