export {
  searchContent,
  executeSearchContent,
  type SearchDiagnostics,
  type SearchExecution,
} from './search.js';
export {
  loadSearchConfig,
  isVectorIndexingConfigured,
  isVectorStoreConfigured,
  DEFAULT_PUBLIC_COLLECTION,
  DEFAULT_PRIVATE_COLLECTION,
  type SearchConfig,
} from './config.js';
export { computeSearchSourceSignature } from './sources.js';
export {
  SearchError,
  type SearchContentOptions,
  type SearchContentResult,
  type SearchDocumentRecord,
  type SearchDomain,
  type SearchRuntimeOverrides,
  type SearchVectorHit,
  type SearchVectorStore,
} from './types.js';
export {
  processSearchOutboxBatch,
  enqueueDeleteByCanonicalItem,
  type SearchOutboxOptions,
  type SearchOutboxBatchResult,
} from './outbox.js';
export {
  enqueueSearchJob,
  processSearchJobsBatch,
  runSearchWorkerTick,
  startSearchWorker,
  type SearchJobType,
  type SearchJobsOptions,
  type SearchJobsBatchResult,
  type SearchWorkerOptions,
  type SearchWorkerState,
  type SearchSyncTickResult,
  type SearchWorkerTickResult,
  type SearchWorkerHandle,
} from './jobs.js';
export {
  enqueueQdrantOutbox,
  writeSearchDocument,
  deleteSearchDocumentAndEnqueue,
  upsertPrivateSearchDocument,
  deletePrivateSearchDocument,
  syncUserMemories,
  rebuildSearchIndex,
  cleanupExpiredSearchDocuments,
  type PrivateDocumentInput,
  type RebuildOptions,
  type RebuildResult,
  type QdrantOutboxInput,
} from './indexing.js';
