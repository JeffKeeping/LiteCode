import type { AttachmentMeta, DerivedMessage, SessionEvent } from './types.js';

export type SurfaceNodeState = 'current' | 'shadowed' | 'log-only';

export interface SurfaceNode {
  event: SessionEvent;
  state: SurfaceNodeState;
  shadowedBySeq?: number;
}

const CONVERSATION_TYPES = new Set([
  'user/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'runtime/context',
  'compaction/prune',
  'compaction/summary',
  'compaction/spill',
]);

/**
 * Non-destructive SessionSurface isolating the full-fidelity audit log
 * from the active model-visible context window.
 */
export class SessionSurface {
  private readonly nodes: SurfaceNode[] = [];

  applyEvent(event: SessionEvent): void {
    const isSurfaceCandidate = CONVERSATION_TYPES.has(event.type);
    const node: SurfaceNode = {
      event,
      state: isSurfaceCandidate ? 'current' : 'log-only',
    };

    if (event.surfaceOp && event.surfaceOp.op === 'replace') {
      const { start, end } = event.surfaceOp;
      for (const existing of this.nodes) {
        if (
          existing.state === 'current' &&
          existing.event.seq >= start &&
          existing.event.seq <= end
        ) {
          existing.state = 'shadowed';
          existing.shadowedBySeq = event.seq;
        }
      }
    }

    this.nodes.push(node);
  }

  rebuild(events: readonly SessionEvent[]): void {
    this.nodes.length = 0;
    for (const ev of events) {
      this.applyEvent(ev);
    }
  }

  getAllNodes(): readonly SurfaceNode[] {
    return this.nodes;
  }

  getActiveNodes(): SurfaceNode[] {
    return this.nodes.filter((n) => n.state === 'current');
  }

  getShadowedNodes(): SurfaceNode[] {
    return this.nodes.filter((n) => n.state === 'shadowed');
  }

  /**
   * Derives normalized model-visible messages strictly from active Surface nodes.
   */
  deriveMessages(): DerivedMessage[] {
    const out: DerivedMessage[] = [];
    for (const node of this.nodes) {
      if (node.state !== 'current') continue;
      const ev = node.event;
      switch (ev.type) {
        case 'user/message':
          out.push({
            seq: ev.seq,
            role: 'user',
            content: ev.payload.content ?? ev.payload.text ?? '',
            source: ev.source ?? 'user',
            attachments: ev.payload.attachments as AttachmentMeta[] | undefined,
          });
          break;
        case 'runtime/context':
          out.push({
            seq: ev.seq,
            role: 'user',
            content: ev.payload.snapshotText ?? '',
            source: 'plugin',
          });
          break;
        case 'assistant/message': {
          // Never send system error banners or empty assistant placeholders to the LLM
          if (ev.source === 'system' && ev.payload.error) break;
          const blocks = ev.payload.blocks;
          const text = typeof ev.payload.text === 'string' ? ev.payload.text : '';
          const thinking = typeof ev.payload.thinking === 'string' ? ev.payload.thinking : '';
          const hasBlocks = Array.isArray(blocks) && blocks.length > 0;
          if (!hasBlocks && !text.trim() && !thinking.trim()) break;
          out.push({
            seq: ev.seq,
            role: 'assistant',
            content: hasBlocks ? blocks : text,
            source: 'assistant',
            sourceProviderId:
              typeof ev.payload.sourceProviderId === 'string'
                ? ev.payload.sourceProviderId
                : undefined,
            sourceModelId:
              typeof ev.payload.sourceModelId === 'string'
                ? ev.payload.sourceModelId
                : undefined,
            interrupted: Boolean(ev.payload.interrupted),
          });
          break;
        }
        case 'tool/result':
          out.push({
            seq: ev.seq,
            role: 'tool',
            content: ev.payload.content ?? ev.payload.modelContent ?? '',
            toolCallId: String(ev.payload.toolCallId ?? ''),
            toolName: String(ev.payload.toolName ?? ''),
            isError: Boolean(ev.payload.isError),
          });
          break;
        case 'compaction/prune':
          out.push({
            seq: ev.seq,
            role: 'tool',
            content: ev.payload.prunedContent ?? '',
            toolCallId: String(ev.payload.toolCallId ?? ''),
            toolName: String(ev.payload.toolName ?? ''),
            isError: Boolean(ev.payload.isError),
          });
          break;
        case 'compaction/spill':
          out.push({
            seq: ev.seq,
            role: 'tool',
            content: ev.payload.inlineSummary ?? '',
            toolCallId: String(ev.payload.toolCallId ?? ''),
            toolName: String(ev.payload.toolName ?? ''),
            isError: Boolean(ev.payload.isError),
          });
          break;
        case 'compaction/summary':
          out.push({
            seq: ev.seq,
            role: 'user',
            content: ev.payload.summaryText ?? '',
            source: 'system',
          });
          break;
        default:
          break;
      }
    }
    return out;
  }
}
