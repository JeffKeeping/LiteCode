import fs from 'node:fs';
import path from 'node:path';

export interface StreamingEditSnapshot {
  toolCallId: string;
  toolName: string;
  path?: string;
  created?: boolean;
  /** Round-16 Item 3: Live streamed UTF-8 content byte count (displayed as `1 KB` -> `14.5 KB`) */
  bytesWritten: number;
  addedLines: number;
  removedLines: number;
}

/**
 * Formats streamed UTF-8 byte count into a clean integer tabular-nums KB indicator:
 * - <= 0 B: ''
 * - 1 B .. 1024 B: '1 KB' (ceil for < 1 KB)
 * - > 1024 B: rounded integer KB ('2 KB', '6 KB', '14 KB', '128 KB')
 */
export function formatStreamingSizeKb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const kb = bytes < 1024 ? 1 : Math.max(1, Math.round(bytes / 1024));
  return `${kb} KB`;
}

function utf8BytesOfChar(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  // UTF-16 surrogate halves combine into a 4-byte UTF-8 sequence (2 bytes per half)
  if (code >= 0xd800 && code <= 0xdfff) return 2;
  return 3;
}

type ParserState =
  | 'expect_obj_start'
  | 'expect_key_or_end'
  | 'in_key'
  | 'expect_colon'
  | 'expect_value'
  | 'in_string_value'
  | 'in_non_string_value';

interface TrackedCall {
  id: string;
  toolName: string;
  state: ParserState;
  depth: number;
  nestedString: boolean;
  nestedEscape: boolean;
  escapePending: boolean;
  unicodeBuf: string | null;
  currentKey: string;
  pathBuf: string;
  pathComplete: boolean;
  resolvedCreated: boolean | undefined;
  contentChars: number;
  contentBytes: number;
  contentNewlines: number;
  targetChars: number;
  targetBytes: number;
  targetNewlines: number;
  replacementChars: number;
  replacementBytes: number;
  replacementNewlines: number;
  lastEmittedPath: string;
  lastEmittedBytes: number;
  lastEmittedAdded: number;
  lastEmittedRemoved: number;
  lastEmitMs: number;
  emittedOnce: boolean;
}

const STREAMABLE_EDIT_TOOLS = new Set(['write_file', 'create_file', 'edit_file']);

export function isStreamableFileEditTool(toolName: string): boolean {
  return STREAMABLE_EDIT_TOOLS.has(toolName);
}

/**
 * Round-15 & Round-16 Item 3: O(delta) Streaming JSON Tool-Call Size Tracker.
 * Parses partial SSE `tool_call_delta` chunks for `write_file` / `create_file` / `edit_file`
 * without repeated JSON.parse, immediately resolving the target `path` and incrementally
 * counting exact UTF-8 `bytesWritten` (plus line counts) across arbitrary chunk boundaries.
 */
export class StreamingEditTracker {
  private readonly calls = new Map<string, TrackedCall>();
  private readonly workspacePath: string;
  private readonly throttleMs: number;

  constructor(options: { workspacePath: string; throttleMs?: number }) {
    this.workspacePath = options.workspacePath;
    this.throttleMs = options.throttleMs ?? 85;
  }

  onStart(toolCallId: string, toolName: string): void {
    if (!isStreamableFileEditTool(toolName)) return;
    if (this.calls.has(toolCallId)) return;
    this.calls.set(toolCallId, {
      id: toolCallId,
      toolName,
      state: 'expect_obj_start',
      depth: 0,
      nestedString: false,
      nestedEscape: false,
      escapePending: false,
      unicodeBuf: null,
      currentKey: '',
      pathBuf: '',
      pathComplete: false,
      resolvedCreated: toolName === 'edit_file' ? false : undefined,
      contentChars: 0,
      contentBytes: 0,
      contentNewlines: 0,
      targetChars: 0,
      targetBytes: 0,
      targetNewlines: 0,
      replacementChars: 0,
      replacementBytes: 0,
      replacementNewlines: 0,
      lastEmittedPath: '',
      lastEmittedBytes: -1,
      lastEmittedAdded: -1,
      lastEmittedRemoved: -1,
      lastEmitMs: 0,
      emittedOnce: false,
    });
  }

  onDelta(
    toolCallId: string,
    argumentsDelta: string,
    nowMs = Date.now()
  ): StreamingEditSnapshot | null {
    const slot = this.calls.get(toolCallId);
    if (!slot || !argumentsDelta) return null;

    const wasPathComplete = slot.pathComplete;
    this.feed(slot, argumentsDelta);

    const pathJustCompleted = !wasPathComplete && slot.pathComplete && slot.pathBuf.length > 0;
    if (pathJustCompleted && slot.resolvedCreated === undefined) {
      slot.resolvedCreated = this.checkWillCreate(slot.toolName, slot.pathBuf);
    }

    if (!slot.pathComplete || !slot.pathBuf) {
      return null;
    }

    const snap = this.buildSnapshot(slot);
    const changed =
      snap.path !== slot.lastEmittedPath ||
      snap.bytesWritten !== slot.lastEmittedBytes ||
      snap.addedLines !== slot.lastEmittedAdded ||
      snap.removedLines !== slot.lastEmittedRemoved;

    if (!changed) return null;

    // Immediate emit on first path discovery (0ms latency); throttle subsequent byte ticks
    if (!slot.emittedOnce || pathJustCompleted || nowMs - slot.lastEmitMs >= this.throttleMs) {
      slot.emittedOnce = true;
      slot.lastEmitMs = nowMs;
      slot.lastEmittedPath = snap.path ?? '';
      slot.lastEmittedBytes = snap.bytesWritten;
      slot.lastEmittedAdded = snap.addedLines;
      slot.lastEmittedRemoved = snap.removedLines;
      return snap;
    }
    return null;
  }

  flush(toolCallId: string): StreamingEditSnapshot | null {
    const slot = this.calls.get(toolCallId);
    if (!slot || !slot.pathBuf) return null;
    if (slot.resolvedCreated === undefined) {
      slot.resolvedCreated = this.checkWillCreate(slot.toolName, slot.pathBuf);
    }
    const snap = this.buildSnapshot(slot);
    this.calls.delete(toolCallId);
    if (
      snap.path === slot.lastEmittedPath &&
      snap.bytesWritten === slot.lastEmittedBytes &&
      snap.addedLines === slot.lastEmittedAdded &&
      snap.removedLines === slot.lastEmittedRemoved
    ) {
      return null;
    }
    return snap;
  }

  clear(toolCallId: string): void {
    this.calls.delete(toolCallId);
  }

  private checkWillCreate(toolName: string, rawPath: string): boolean {
    if (toolName === 'edit_file') return false;
    try {
      const resolved = path.isAbsolute(rawPath)
        ? rawPath
        : path.resolve(this.workspacePath, rawPath);
      return !fs.existsSync(resolved);
    } catch {
      return toolName === 'create_file' || toolName === 'write_file';
    }
  }

  private buildSnapshot(slot: TrackedCall): StreamingEditSnapshot {
    const isEdit = slot.toolName === 'edit_file';
    const bytesWritten = isEdit
      ? slot.targetBytes + slot.replacementBytes
      : slot.contentBytes;
    const addedLines = isEdit
      ? slot.replacementChars > 0
        ? slot.replacementNewlines + 1
        : 0
      : slot.contentChars > 0
        ? slot.contentNewlines + 1
        : 0;
    const removedLines = isEdit
      ? slot.targetChars > 0
        ? slot.targetNewlines + 1
        : 0
      : 0;

    return {
      toolCallId: slot.id,
      toolName: slot.toolName,
      path: slot.pathBuf || undefined,
      created: slot.resolvedCreated,
      bytesWritten,
      addedLines,
      removedLines,
    };
  }

  private recordDecodedChar(slot: TrackedCall, ch: string): void {
    const k = slot.currentKey;
    if (k === 'path' || k === 'file_path' || k === 'filePath') {
      if (slot.pathBuf.length < 512) {
        slot.pathBuf += ch;
      }
      return;
    }
    if (k === 'content') {
      slot.contentChars += 1;
      slot.contentBytes += utf8BytesOfChar(ch);
      if (ch === '\n') slot.contentNewlines += 1;
      return;
    }
    if (k === 'target' || k === 'old_string' || k === 'oldText') {
      slot.targetChars += 1;
      slot.targetBytes += utf8BytesOfChar(ch);
      if (ch === '\n') slot.targetNewlines += 1;
      return;
    }
    if (k === 'replacement' || k === 'new_string' || k === 'newText') {
      slot.replacementChars += 1;
      slot.replacementBytes += utf8BytesOfChar(ch);
      if (ch === '\n') slot.replacementNewlines += 1;
    }
  }

  private feed(slot: TrackedCall, delta: string): void {
    for (let i = 0; i < delta.length; i++) {
      const ch = delta[i]!;

      if (slot.unicodeBuf !== null) {
        slot.unicodeBuf += ch;
        if (slot.unicodeBuf.length === 4) {
          const code = Number.parseInt(slot.unicodeBuf, 16);
          const decoded = Number.isNaN(code) ? '' : String.fromCharCode(code);
          slot.unicodeBuf = null;
          if (slot.state === 'in_key') {
            slot.currentKey += decoded;
          } else if (slot.state === 'in_string_value') {
            if (decoded) this.recordDecodedChar(slot, decoded);
          }
        }
        continue;
      }

      if (slot.state === 'expect_obj_start') {
        if (ch === '{') {
          slot.depth = 1;
          slot.state = 'expect_key_or_end';
        }
        continue;
      }

      if (slot.state === 'expect_key_or_end') {
        if (ch === '"') {
          slot.currentKey = '';
          slot.escapePending = false;
          slot.state = 'in_key';
        }
        continue;
      }

      if (slot.state === 'in_key') {
        if (slot.escapePending) {
          slot.escapePending = false;
          if (ch === 'u') {
            slot.unicodeBuf = '';
          } else {
            slot.currentKey += ch;
          }
          continue;
        }
        if (ch === '\\') {
          slot.escapePending = true;
        } else if (ch === '"') {
          slot.state = 'expect_colon';
        } else {
          slot.currentKey += ch;
        }
        continue;
      }

      if (slot.state === 'expect_colon') {
        if (ch === ':') {
          slot.state = 'expect_value';
        }
        continue;
      }

      if (slot.state === 'expect_value') {
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') continue;
        if (ch === '"') {
          slot.escapePending = false;
          if (
            slot.currentKey === 'path' ||
            slot.currentKey === 'file_path' ||
            slot.currentKey === 'filePath'
          ) {
            slot.pathBuf = '';
            slot.pathComplete = false;
          }
          slot.state = 'in_string_value';
        } else {
          slot.nestedString = false;
          slot.nestedEscape = false;
          if (ch === '{' || ch === '[') {
            slot.depth += 1;
          } else if (ch === ',') {
            slot.state = 'expect_key_or_end';
            continue;
          }
          slot.state = 'in_non_string_value';
        }
        continue;
      }

      if (slot.state === 'in_string_value') {
        if (slot.escapePending) {
          slot.escapePending = false;
          if (ch === 'u') {
            slot.unicodeBuf = '';
          } else if (ch === 'n') {
            this.recordDecodedChar(slot, '\n');
          } else if (ch === 'r') {
            this.recordDecodedChar(slot, '\r');
          } else if (ch === 't') {
            this.recordDecodedChar(slot, '\t');
          } else {
            this.recordDecodedChar(slot, ch);
          }
          continue;
        }
        if (ch === '\\') {
          slot.escapePending = true;
        } else if (ch === '"') {
          if (
            slot.currentKey === 'path' ||
            slot.currentKey === 'file_path' ||
            slot.currentKey === 'filePath'
          ) {
            slot.pathComplete = true;
          }
          slot.state = 'expect_key_or_end';
        } else {
          this.recordDecodedChar(slot, ch);
        }
        continue;
      }

      if (slot.state === 'in_non_string_value') {
        if (slot.nestedString) {
          if (slot.nestedEscape) {
            slot.nestedEscape = false;
          } else if (ch === '\\') {
            slot.nestedEscape = true;
          } else if (ch === '"') {
            slot.nestedString = false;
          }
          continue;
        }
        if (ch === '"') {
          slot.nestedString = true;
          continue;
        }
        if (ch === '{' || ch === '[') {
          slot.depth += 1;
          continue;
        }
        if (ch === '}' || ch === ']') {
          slot.depth = Math.max(0, slot.depth - 1);
          if (slot.depth === 1) {
            slot.state = 'expect_key_or_end';
          }
          continue;
        }
        if (ch === ',' && slot.depth === 1) {
          slot.state = 'expect_key_or_end';
        }
      }
    }
  }
}
