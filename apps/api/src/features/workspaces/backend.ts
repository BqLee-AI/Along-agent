import type { WorkspaceGrant } from '@along/contracts';
import { isCloudGrant } from './cloud/grant.js';
import { listCloudFiles, readCloudFile, searchCloudFiles } from './cloud/files.js';

// Host reads cross the stdio MCP boundary. A cloud grant must never be
// interpreted as a host registration, even if deployment settings change.
export type WorkspaceBackend =
  | { kind: 'host-fs' }
  | {
      kind: 'cloud-object';
      listWorkspaceFiles: typeof listCloudFiles;
      searchWorkspaceFiles: typeof searchCloudFiles;
      readWorkspaceFile: typeof readCloudFile;
    };

const host: WorkspaceBackend = { kind: 'host-fs' };
const cloud: WorkspaceBackend = {
  kind: 'cloud-object',
  listWorkspaceFiles: listCloudFiles,
  searchWorkspaceFiles: searchCloudFiles,
  readWorkspaceFile: readCloudFile,
};
export function workspaceBackend(grant: WorkspaceGrant): WorkspaceBackend {
  return isCloudGrant(grant) ? cloud : host;
}
