export { createVfs } from './vfs'
export { createIdbPersistence, loadSeedFlag, saveSeedFlag, encodeVfsSlab, decodeVfsSlab } from './persistence'
export { startAutoSave } from './auto-save'
export { seedStarterProject, migrateStarter, ensureStarterProject } from './starter'
export { vfsPath } from './types'
export { checkEgressUrl, createQuotaVfs, VfsQuotaError } from './policy'
export type { EgressPolicy, VfsQuota, IsolatePolicy } from './policy'
export { VfsCheckpointManager } from './checkpoints'
export type { CheckpointMeta, CheckpointDiff, CheckpointMemoryStats } from './checkpoints'
export {
  syncWorkspaceToS3,
  loadDeltaFromS3,
  compactS3Workspace,
  listS3Keys,
  clearS3PackCache,
  isSyncExcluded,
  S3_STATE_PATH,
} from './s3-sync'
export type { DeltaManifest, DeltaManifestEntry, SyncResult, LoadDeltaResult, CompactResult } from './s3-sync'
export type { Vfs, VfsPersistence, VfsEvent, VfsStat, VfsFileMap, VfsMemoryStats } from './types'
