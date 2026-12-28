export interface NativeKnowledgeOpenClawWorkspaceConfig {
  enabled: boolean;
  bootstrapFiles: string[];
  handoffGlobs: string[];
  dailySummaryGlobs: string[];
  automationNoteGlobs: string[];
  workspaceDocGlobs: string[];
  excludeGlobs: string[];
  sharedSafeGlobs: string[];
  /** Snapshot age before a background refresh, in milliseconds. Default: 60,000; 0 refreshes every recall. */
  refreshAfterMs?: number;
}
