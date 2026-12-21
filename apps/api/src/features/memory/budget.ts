// Unified memory recall and disclosure budget constants (Phase 2A).
// Centralizing these bounds prevents drift between runtime freezing, standing tasks,
// read-only shared queries, and explicit tool recall.

export const RUN_MEMORY_FREEZE_LIMIT = 8;
export const RUN_RECENT_BACKGROUND_LIMIT = 4;
export const RUN_MEMORY_CATALOG_LIMIT = 20;
export const PUBLIC_MEMORY_RECALL_LIMIT = 4;
export const STANDING_MEMORY_FREEZE_LIMIT = 4;
export const ACCOUNT_CANDIDATE_WINDOW = 24;
export const ACCOUNT_OVERVIEW_LIMIT = 20;
export const TOOL_RECALL_FALLBACK_LIMIT = 5;
export const TOOL_RECALL_MAX_BYTES = 220_000;
