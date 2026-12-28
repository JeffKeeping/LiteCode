export type SessionEventType =
  | 'session/created'
  | 'turn/start'
  | 'step/start'
  | 'user/message'
  | 'assistant/chunk'
  | 'assistant/message'
  | 'tool/call'
  | 'tool/result'
  | 'agent/inbox/spliced'
  | 'sandbox/mode'
  | 'approval/policy'
  | 'plan/mode'
  | 'runtime/context'
  | 'compaction/spill'
  | 'compaction/prune'
  | 'compaction/summary'
  | 'subagent/update'
  | 'todo/update'
  | 'diff/recorded'
  | 'approval/request'
  | 'approval/decision'
  | 'model/switch'
  | 'turn/end';

export interface SurfaceOp {
  op: 'replace';
  start: number;
  end: number;
}

export interface AttachmentMeta {
  id: string;
  sha256: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  relativePath: string;
  kind?: 'image' | 'video' | 'document';
  localPath?: string;
  mediaUrl?: string;
  previewDataUrl?: string;
}

export interface SessionEvent<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  seq: number;
  id: string;
  sessionId: string;
  timestamp: number;
  type: SessionEventType;
  source?: 'user' | 'assistant' | 'plugin' | 'system';
  payload: TPayload;
  surfaceOp?: SurfaceOp;
  sourceEventSeqs?: number[];
}

export interface SessionMetadata {
  id: string;
  title: string;
  workspacePath: string | null;
  folderName: string | null;
  createdAt: number;
  updatedAt: number;
  blank: boolean;
  userRenamed?: boolean;
  messageCount: number;
  lastPreview: string;
  providerId?: string;
  modelId?: string;
  reasoningEffort?: string;
  permissionPreset?: 'strict' | 'review' | 'full' | 'custom';
  toolMode?: 'native' | 'code' | 'both';
}

export interface DerivedMessage {
  seq: number;
  role: 'user' | 'assistant' | 'tool';
  content: unknown;
  source?: 'user' | 'assistant' | 'plugin' | 'system';
  sourceProviderId?: string;
  sourceModelId?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  interrupted?: boolean;
  attachments?: AttachmentMeta[];
}

export interface ProjectionDef<TState = unknown> {
  key: string;
  init: () => TState;
  apply: (state: TState, event: SessionEvent) => TState;
  validate?: (state: unknown) => boolean;
}

export interface ProjectionSnapshot {
  sessionId: string;
  asOfSeq: number;
  values: Record<string, unknown>;
}

export interface WorkspaceSessionGroup {
  groupKey: string;
  label: string;
  workspacePath: string | null;
  sessions: SessionMetadata[];
}

export interface TurnOutlineItem {
  id: string;
  seq: number;
  index: number;
  summary: string;
  timestamp: number;
}
