import crypto from 'node:crypto';
import type { ContentBlock, LlmMessage, ProviderId } from './types.js';

export interface SanitizeMessagesOptions {
  targetProviderId: ProviderId;
  targetModelId?: string;
  targetProtocol: 'openai' | 'anthropic';
  /** Force cross-provider mode even if messages lack explicit sourceProviderId metadata */
  forceCrossProvider?: boolean;
  /** Max chars kept for historical (non-current-turn) tool outputs (default: 12000; cross-provider: 6000) */
  maxHistoricalToolChars?: number;
  /** Max base64 length kept for historical turns' inline media before collapsing to placeholder */
  maxHistoricalMediaBase64Chars?: number;
}

export interface SanitizeMessagesResult {
  messages: LlmMessage[];
  crossProviderDetected: boolean;
  strippedThinkingBlocks: number;
  normalizedToolCallIds: number;
  droppedOrphanToolResults: number;
  trimmedHistoricalPayloads: number;
}

const VALID_TOOL_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

function normalizeCrossProviderToolId(rawId: string, idMap: Map<string, string>): string {
  const clean = String(rawId ?? '').trim();
  if (!clean) return '';
  const existing = idMap.get(clean);
  if (existing) return existing;
  if (VALID_TOOL_ID_RE.test(clean) && !clean.startsWith('call_0_')) {
    idMap.set(clean, clean);
    return clean;
  }
  const hash = crypto.createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 18);
  const mapped = `call_${hash}`;
  idMap.set(clean, mapped);
  return mapped;
}

function trimLargeTextPayload(text: string, maxChars: number, label: string): { text: string; trimmed: boolean } {
  if (text.length <= maxChars) return { text, trimmed: false };
  const headLen = Math.max(200, Math.floor(maxChars * 0.65));
  const tailLen = Math.max(120, Math.floor(maxChars * 0.25));
  const head = text.slice(0, headLen);
  const tail = text.slice(text.length - tailLen);
  return {
    text: `${head}\n\n[... ${label} trimmed for gateway stability: ${text.length} chars -> ${headLen + tailLen} chars ...]\n\n${tail}`,
    trimmed: true,
  };
}

/**
 * Round-31 P0 Cross-Provider / Cross-Model Context Sanitizer:
 * 1) Whitelist-strips vendor-private fields (`thought_signature`, `signature`, `provider_metadata`,
 *    cross-provider/prior-turn `thinking` blocks) so another vendor's reasoning artifacts never hang gateways.
 * 2) Normalizes incompatible `tool_call_id` formats across providers and guarantees strict tool_use <-> tool_result pairing.
 * 3) Slims historical (non-current-turn) oversized tool outputs & Base64 images/videos to prevent multi-MB stalls & OOM.
 */
export function sanitizeMessagesForProvider(
  rawMessages: readonly LlmMessage[],
  options: SanitizeMessagesOptions
): SanitizeMessagesResult {
  let crossProviderDetected = Boolean(options.forceCrossProvider);
  for (const m of rawMessages) {
    if (m.sourceProviderId && m.sourceProviderId !== options.targetProviderId) {
      crossProviderDetected = true;
      break;
    }
    if (m.sourceModelId && options.targetModelId && m.sourceModelId !== options.targetModelId) {
      crossProviderDetected = true;
      break;
    }
  }

  // Locate the latest real user turn boundary (historical turns precede this index)
  let lastUserTurnIdx = -1;
  for (let i = rawMessages.length - 1; i >= 0; i--) {
    if (rawMessages[i]!.role === 'user') {
      lastUserTurnIdx = i;
      break;
    }
  }

  const maxHistToolChars =
    options.maxHistoricalToolChars ?? (crossProviderDetected ? 6_000 : 12_000);
  const maxHistMediaChars =
    options.maxHistoricalMediaBase64Chars ?? (crossProviderDetected ? 0 : 16_384);
  const maxHistTextChars = crossProviderDetected ? 32_000 : 64_000;

  let strippedThinkingBlocks = 0;
  let normalizedToolCallIds = 0;
  let droppedOrphanToolResults = 0;
  let trimmedHistoricalPayloads = 0;

  const toolIdMap = new Map<string, string>();
  const firstPass: LlmMessage[] = [];
  let activePendingToolIds = new Set<string>();

  for (let idx = 0; idx < rawMessages.length; idx++) {
    const msg = rawMessages[idx]!;
    const isHistorical = lastUserTurnIdx >= 0 && idx < lastUserTurnIdx;
    const isDifferentOrigin =
      crossProviderDetected ||
      Boolean(msg.sourceProviderId && msg.sourceProviderId !== options.targetProviderId) ||
      Boolean(msg.sourceModelId && options.targetModelId && msg.sourceModelId !== options.targetModelId);

    if (msg.role === 'tool') {
      const rawId = String(msg.toolCallId ?? '').trim();
      const mappedId = crossProviderDetected
        ? normalizeCrossProviderToolId(rawId, toolIdMap)
        : rawId;
      if (!mappedId || !activePendingToolIds.has(mappedId)) {
        droppedOrphanToolResults += 1;
        continue;
      }
      activePendingToolIds.delete(mappedId);

      let cleanContent: string | ContentBlock[];
      if (Array.isArray(msg.content)) {
        const cleanBlocks: ContentBlock[] = [];
        for (const blk of msg.content) {
          if (!blk || typeof blk !== 'object') continue;
          if (blk.type === 'text') {
            const rawTxt = String(blk.text ?? '');
            if (isHistorical && rawTxt.length > maxHistToolChars) {
              const t = trimLargeTextPayload(rawTxt, maxHistToolChars, 'historical tool output');
              trimmedHistoricalPayloads += 1;
              cleanBlocks.push({ type: 'text', text: t.text });
            } else {
              cleanBlocks.push({ type: 'text', text: rawTxt });
            }
          } else if (blk.type === 'image') {
            const b64 = typeof blk.base64 === 'string' ? blk.base64 : '';
            if (isHistorical && b64.length > maxHistMediaChars) {
              trimmedHistoricalPayloads += 1;
              const kb = Math.max(1, Math.round((b64.length * 0.75) / 1024));
              cleanBlocks.push({
                type: 'text',
                text: `[Historical screenshot omitted (${blk.mimeType || 'image'}, ~${kb} KB)]`,
              });
            } else if (b64) {
              cleanBlocks.push({
                type: 'image',
                mimeType: blk.mimeType || 'image/jpeg',
                base64: b64,
              });
            }
          } else if (blk.type === 'video') {
            const b64 = typeof blk.base64 === 'string' ? blk.base64 : '';
            if (isHistorical && b64.length > maxHistMediaChars) {
              trimmedHistoricalPayloads += 1;
              cleanBlocks.push({
                type: 'text',
                text: `[Historical video omitted (${blk.mimeType || 'video'})]`,
              });
            } else if (b64) {
              cleanBlocks.push({
                type: 'video',
                mimeType: blk.mimeType || 'video/mp4',
                base64: b64,
              });
            }
          }
        }
        cleanContent = cleanBlocks.length > 0 ? cleanBlocks : '(empty output)';
      } else {
        const rawTxt = typeof msg.content === 'string' ? msg.content : String(msg.content ?? '');
        if (isHistorical && rawTxt.length > maxHistToolChars) {
          const t = trimLargeTextPayload(rawTxt, maxHistToolChars, 'historical tool output');
          trimmedHistoricalPayloads += 1;
          cleanContent = t.text;
        } else {
          cleanContent = rawTxt || '(empty output)';
        }
      }

      firstPass.push({
        role: 'tool',
        toolCallId: mappedId,
        ...(msg.toolName ? { toolName: msg.toolName } : {}),
        content: cleanContent,
      });
      continue;
    }

    // Before starting a non-tool message, close any dangling tool calls from the prior assistant message
    if (activePendingToolIds.size > 0) {
      for (const danglingId of activePendingToolIds) {
        firstPass.push({
          role: 'tool',
          toolCallId: danglingId,
          content: '[Tool output omitted during session continuation]',
        });
      }
      activePendingToolIds = new Set();
    }

    if (msg.role === 'assistant') {
      if (Array.isArray(msg.content)) {
        const cleanBlocks: ContentBlock[] = [];
        const nextPending = new Set<string>();
        for (const blk of msg.content) {
          if (!blk || typeof blk !== 'object') continue;
          if (blk.type === 'thinking') {
            // Strip ALL cross-provider thinking blocks & prior-turn private reasoning/signatures
            if (isDifferentOrigin || isHistorical) {
              strippedThinkingBlocks += 1;
              continue;
            }
            if (typeof blk.thinking === 'string' && blk.thinking.trim()) {
              // Whitelist strictly `{ type: 'thinking', thinking }` — drop vendor `signature` / private fields
              cleanBlocks.push({ type: 'thinking', thinking: blk.thinking });
            }
          } else if (blk.type === 'text') {
            const rawTxt = String(blk.text ?? '');
            if (!rawTxt.trim()) continue;
            if (isHistorical && rawTxt.length > maxHistTextChars) {
              const t = trimLargeTextPayload(rawTxt, maxHistTextChars, 'historical assistant message');
              trimmedHistoricalPayloads += 1;
              cleanBlocks.push({ type: 'text', text: t.text });
            } else {
              cleanBlocks.push({ type: 'text', text: rawTxt });
            }
          } else if (blk.type === 'tool_use') {
            const rawId = String(blk.id ?? '').trim();
            const rawName = String(blk.name ?? '').trim();
            if (!rawId || !rawName) continue;
            const mappedId = crossProviderDetected
              ? normalizeCrossProviderToolId(rawId, toolIdMap)
              : rawId;
            if (mappedId !== rawId) normalizedToolCallIds += 1;
            const cleanInput =
              blk.input && typeof blk.input === 'object' && !Array.isArray(blk.input)
                ? blk.input
                : {};
            cleanBlocks.push({
              type: 'tool_use',
              id: mappedId,
              name: rawName,
              input: cleanInput,
              ...(typeof blk.rawArguments === 'string' && blk.rawArguments.trim()
                ? { rawArguments: blk.rawArguments }
                : {}),
            });
            nextPending.add(mappedId);
          }
        }
        if (cleanBlocks.length === 0) continue;
        firstPass.push({
          role: 'assistant',
          content: cleanBlocks,
        });
        activePendingToolIds = nextPending;
      } else {
        const rawTxt = typeof msg.content === 'string' ? msg.content : String(msg.content ?? '');
        if (!rawTxt.trim()) continue;
        const finalTxt =
          isHistorical && rawTxt.length > maxHistTextChars
            ? (() => {
                trimmedHistoricalPayloads += 1;
                return trimLargeTextPayload(rawTxt, maxHistTextChars, 'historical assistant message').text;
              })()
            : rawTxt;
        firstPass.push({
          role: 'assistant',
          content: finalTxt,
        });
      }
      continue;
    }

    // User / system / developer message: whitelist content blocks & slim historical media
    if (Array.isArray(msg.content)) {
      const cleanBlocks: ContentBlock[] = [];
      for (const blk of msg.content) {
        if (!blk || typeof blk !== 'object') continue;
        if (blk.type === 'text') {
          const rawTxt = String(blk.text ?? '');
          if (!rawTxt.trim()) continue;
          if (isHistorical && rawTxt.length > maxHistTextChars) {
            const t = trimLargeTextPayload(rawTxt, maxHistTextChars, 'historical user message');
            trimmedHistoricalPayloads += 1;
            cleanBlocks.push({ type: 'text', text: t.text });
          } else {
            cleanBlocks.push({ type: 'text', text: rawTxt });
          }
        } else if (blk.type === 'image') {
          const b64 = typeof blk.base64 === 'string' ? blk.base64 : '';
          if (isHistorical && b64.length > maxHistMediaChars) {
            trimmedHistoricalPayloads += 1;
            const kb = Math.max(1, Math.round((b64.length * 0.75) / 1024));
            cleanBlocks.push({
              type: 'text',
              text: `[Historical attached image omitted (${blk.mimeType || 'image'}, ~${kb} KB)]`,
            });
          } else if (b64) {
            cleanBlocks.push({
              type: 'image',
              mimeType: blk.mimeType || 'image/jpeg',
              base64: b64,
            });
          }
        } else if (blk.type === 'video') {
          const b64 = typeof blk.base64 === 'string' ? blk.base64 : '';
          if (isHistorical && b64.length > maxHistMediaChars) {
            trimmedHistoricalPayloads += 1;
            cleanBlocks.push({
              type: 'text',
              text: `[Historical attached video omitted (${blk.mimeType || 'video'})]`,
            });
          } else if (b64) {
            cleanBlocks.push({
              type: 'video',
              mimeType: blk.mimeType || 'video/mp4',
              base64: b64,
            });
          }
        }
      }
      if (cleanBlocks.length === 0) continue;
      firstPass.push({
        role: msg.role,
        content: cleanBlocks,
      });
    } else {
      const rawTxt = typeof msg.content === 'string' ? msg.content : String(msg.content ?? '');
      if (!rawTxt.trim()) continue;
      const finalTxt =
        isHistorical && rawTxt.length > maxHistTextChars
          ? (() => {
              trimmedHistoricalPayloads += 1;
              return trimLargeTextPayload(rawTxt, maxHistTextChars, 'historical user message').text;
            })()
          : rawTxt;
      firstPass.push({
        role: msg.role,
        content: finalTxt,
      });
    }
  }

  // Close any dangling tool calls at the very tail of the history
  if (activePendingToolIds.size > 0) {
    for (const danglingId of activePendingToolIds) {
      firstPass.push({
        role: 'tool',
        toolCallId: danglingId,
        content: '[Tool output omitted during session continuation]',
      });
    }
  }

  return {
    messages: firstPass,
    crossProviderDetected,
    strippedThinkingBlocks,
    normalizedToolCallIds,
    droppedOrphanToolResults,
    trimmedHistoricalPayloads,
  };
}
