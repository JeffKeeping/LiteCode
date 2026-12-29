import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  Play,
  Plus,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type {
  AttachmentMeta,
  InboxQueueState,
  PermissionPreset,
  ProviderId,
  ProviderRouteConfig,
  ReasoningEffort,
  TodoItem,
  TokenMeterState,
} from '../types';
import { CompositeStatusTrigger } from './CompositeStatusTrigger';
import { ContextUsageRing } from './ContextUsageRing';
import { CrispTooltip } from './CrispTooltip';
import { FloatingTodoBar } from './FloatingTodoBar';
import { useActivePopover, usePresence } from './Presence';
import { BrandShieldFullIcon, BrandShieldReviewIcon } from './BrandIcons';
import type { LightboxMediaItem } from './MediaLightbox';
import type { DiffLineComment } from './DiffInspectorDrawer';
import {
  computeClampedPopoverPosition,
  resolveCanvasBoundaryLeft,
  type ClampedPopoverPosition,
} from '../utils/popoverPosition';

export interface ComposerDraftOverride {
  seq: number;
  text: string;
  attachments?: AttachmentMeta[];
}

export interface ComposerInjectedContext {
  seq: number;
  attachments?: AttachmentMeta[];
  fallbackRefText?: string;
}

interface PromptComposerProps {
  centered: boolean;
  running: boolean;
  permissionPreset: PermissionPreset;
  permissionNotice?: string | null;
  tokenMeter?: TokenMeterState | null;
  todos?: TodoItem[];
  draftOverride?: ComposerDraftOverride | null;
  onConsumeDraftOverride?: () => void;
  injectedContext?: ComposerInjectedContext | null;
  onConsumeInjectedContext?: () => void;
  providers: ProviderRouteConfig[];
  activeProviderId: ProviderId | null;
  activeModelId: string | null;
  reasoningEffort: ReasoningEffort;
  inbox: InboxQueueState;
  reviewComments?: DiffLineComment[];
  onRemoveReviewComment?: (id: string) => void;
  onClearReviewComments?: () => void;
  guardError: string | null;
  onDismissGuardError: () => void;
  onSubmit: (text: string, attachments: AttachmentMeta[], mode: 'auto' | 'followup' | 'steer') => void;
  onCancel: () => void;
  onCancelQueued: (id: string) => void;
  onImportLocalFiles: (filePaths: string[]) => Promise<AttachmentMeta[]>;
  onUploadAttachment: (file: File) => Promise<AttachmentMeta>;
  onDropError?: (message: string) => void;
  onOpenMediaLightbox: (item: LightboxMediaItem) => void;
  onSelectPermissionPreset: (preset: 'strict' | 'review' | 'full') => void;
  onSelectModel: (providerId: ProviderId, modelId: string, nextEffort: ReasoningEffort) => void;
  onSelectEffort: (effort: ReasoningEffort) => void;
  onSelectContextWindow: (providerId: ProviderId, modelId: string, contextWindow: number) => void;
  onScanProvider: (providerId: ProviderId) => Promise<void>;
  onOpenModelSettings: () => void;
}

const FILE_ACCEPT_ATTR = [
  'image/*',
  'video/*',
  '.doc', '.docx', '.ppt', '.pptx', '.pdf',
  '.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.xml', '.csv', '.log',
  '.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.cs', '.html', '.css', '.sql', '.sh', '.ps1',
].join(',');

export function isMediaAttachment(att: AttachmentMeta): boolean {
  if (att.kind === 'image' || att.kind === 'video') return true;
  if (att.mimeType?.startsWith('image/') || att.mimeType?.startsWith('video/')) return true;
  return /\.(?:png|jpe?g|webp|gif|bmp|svg|ico|mp4|webm|mov|mkv|avi|m4v)$/i.test(att.name);
}

function getMediaKind(att: AttachmentMeta): 'image' | 'video' {
  if (att.kind === 'video' || att.mimeType?.startsWith('video/')) return 'video';
  if (/\.(?:mp4|webm|mov|mkv|avi|m4v)$/i.test(att.name)) return 'video';
  return 'image';
}

function getInlineDocSvgInner(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return (
      '<rect x="3.25" y="5.25" width="17.5" height="13.5" rx="2.6" />' +
      '<path d="M6.75 15V9.25L9.5 12.35L12.25 9.25V15" />' +
      '<path d="M16.5 9.25V14.75M14.5 12.85L16.5 14.9L18.5 12.85" />'
    );
  }
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cpp|h|hpp|cs|html|htm|css|scss|json|sql|sh|ps1)$/i.test(lower)) {
    return (
      '<path d="M6.5 3.75H14.1L18.5 8.15V18.75C18.5 19.58 17.83 20.25 17 20.25H7C6.17 20.25 5.5 19.58 5.5 18.75V4.75C5.5 4.2 5.95 3.75 6.5 3.75Z" />' +
      '<path d="M13.9 3.9V8.3H18.3" />' +
      '<path d="M10.4 11.75L8.4 13.75L10.4 15.75M13.6 11.75L15.6 13.75L13.6 15.75" />'
    );
  }
  return (
    '<path d="M6.5 3.75H14.1L18.5 8.15V18.75C18.5 19.58 17.83 20.25 17 20.25H7C6.17 20.25 5.5 19.58 5.5 18.75V4.75C5.5 4.2 5.95 3.75 6.5 3.75Z" />' +
    '<path d="M13.9 3.9V8.3H18.3" />' +
    '<path d="M8.75 12.2H15.25M8.75 15.6H13.4" />'
  );
}

function createInlineDocTokenNode(att: AttachmentMeta): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'inline-doc-token';
  span.contentEditable = 'false';
  span.draggable = true;
  span.setAttribute('data-doc-id', att.id);

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'inline-doc-token-icon');
  svg.setAttribute('width', '13.5');
  svg.setAttribute('height', '13.5');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = getInlineDocSvgInner(att.name);

  const nameSpan = document.createElement('span');
  nameSpan.className = 'inline-doc-token-name';
  nameSpan.textContent = att.name;

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'inline-doc-token-remove';
  removeBtn.tabIndex = -1;
  removeBtn.setAttribute('data-doc-remove', att.id);
  removeBtn.setAttribute('aria-label', `Remove ${att.name}`);
  removeBtn.textContent = '×';

  span.appendChild(svg);
  span.appendChild(nameSpan);
  span.appendChild(removeBtn);
  return span;
}

function isDocTokenEl(node: Node | null): node is HTMLElement {
  return (
    node !== null &&
    node.nodeType === Node.ELEMENT_NODE &&
    (node as HTMLElement).classList.contains('inline-doc-token')
  );
}

export const PromptComposer: React.FC<PromptComposerProps> = React.memo(({
  centered,
  running,
  permissionPreset,
  permissionNotice,
  tokenMeter,
  todos,
  draftOverride,
  onConsumeDraftOverride,
  injectedContext,
  onConsumeInjectedContext,
  providers,
  activeProviderId,
  activeModelId,
  reasoningEffort,
  inbox,
  reviewComments,
  onRemoveReviewComment,
  onClearReviewComments,
  guardError,
  onDismissGuardError,
  onSubmit,
  onCancel,
  onCancelQueued,
  onImportLocalFiles,
  onUploadAttachment,
  onDropError,
  onOpenMediaLightbox,
  onSelectPermissionPreset,
  onSelectModel,
  onSelectEffort,
  onSelectContextWindow,
  onScanProvider,
  onOpenModelSettings,
}) => {
  const { t } = useI18n();
  const [mediaAttachments, setMediaAttachments] = useState<AttachmentMeta[]>([]);
  const [removingAttIds, setRemovingAttIds] = useState<Record<string, boolean>>({});
  const [hasEditorContent, setHasEditorContent] = useState(false);
  const { open: permMenuOpen, setOpen: setPermMenuOpen, toggle: togglePermMenu } =
    useActivePopover('permission-menu');
  const permPresence = usePresence(permMenuOpen, 130);
  const [dragActive, setDragActive] = useState(false);
  const permRef = useRef<HTMLDivElement>(null);
  const permPopoverRef = useRef<HTMLDivElement>(null);
  const [permPopoverPos, setPermPopoverPos] = useState<ClampedPopoverPosition | null>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const editorWrapRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const docMapRef = useRef<Map<string, AttachmentMeta>>(new Map());
  const savedRangeRef = useRef<Range | null>(null);
  const draggingDocIdRef = useRef<string | null>(null);
  const pendingDropRangeRef = useRef<Range | null>(null);
  const [dropCaretPos, setDropCaretPos] = useState<{ left: number; top: number; height: number } | null>(null);
  const draggingMediaIdRef = useRef<string | null>(null);
  const [mediaDropTarget, setMediaDropTarget] = useState<{ id: string; side: 'before' | 'after' } | null>(null);

  const saveSelectionRange = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (editor.contains(range.commonAncestorContainer)) {
      savedRangeRef.current = range.cloneRange();
    }
  }, []);

  const syncEditorState = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;

    const liveDocIds = new Set<string>();
    editor.querySelectorAll<HTMLElement>('.inline-doc-token[data-doc-id]').forEach((el) => {
      const id = el.getAttribute('data-doc-id');
      if (id) liveDocIds.add(id);
    });
    for (const id of Array.from(docMapRef.current.keys())) {
      if (!liveDocIds.has(id)) {
        docMapRef.current.delete(id);
      }
    }

    const rawText = (editor.textContent ?? '').replace(/\u00A0/g, ' ');
    const hasDocs = liveDocIds.size > 0;
    const hasText = rawText.trim().length > 0;

    // Clear Chromium's residual <br> when empty so CSS :empty placeholder renders cleanly
    if (!hasDocs && !rawText) {
      if (editor.innerHTML !== '') {
        editor.innerHTML = '';
      }
    }
    setHasEditorContent(hasText || hasDocs);
  }, []);

  const removeDocTokenNode = useCallback(
    (tokenEl: HTMLElement) => {
      const nextSib = tokenEl.nextSibling;
      if (nextSib && nextSib.nodeType === Node.TEXT_NODE) {
        const txt = nextSib.textContent ?? '';
        if (txt === '\u00A0' || txt === ' ') {
          nextSib.parentNode?.removeChild(nextSib);
        } else if (txt.startsWith('\u00A0')) {
          nextSib.textContent = txt.slice(1);
        }
      }
      tokenEl.remove();
      syncEditorState();
      editorRef.current?.focus();
      saveSelectionRange();
    },
    [saveSelectionRange, syncEditorState]
  );

  const clearDocDragUi = useCallback(() => {
    const editor = editorRef.current;
    if (editor) {
      editor.querySelectorAll('.inline-doc-token.dragging').forEach((el) => {
        el.classList.remove('dragging');
      });
    }
    draggingDocIdRef.current = null;
    pendingDropRangeRef.current = null;
    setDropCaretPos(null);
  }, []);

  const resolveEditorDropPosition = useCallback(
    (clientX: number, clientY: number): { range: Range; caret: { left: number; top: number; height: number } } | null => {
      const editor = editorRef.current;
      const wrap = editorWrapRef.current;
      if (!editor || !wrap) return null;
      const wrapRect = wrap.getBoundingClientRect();

      // 1) Check direct hit / horizontal proximity to any inline file chip first for crisp chip-to-chip reorder
      const chips = Array.from(editor.querySelectorAll<HTMLElement>('.inline-doc-token[data-doc-id]'));
      for (const chip of chips) {
        const rect = chip.getBoundingClientRect();
        if (clientY >= rect.top - 6 && clientY <= rect.bottom + 6 && clientX >= rect.left - 8 && clientX <= rect.right + 8) {
          const range = document.createRange();
          const placeBefore = clientX < rect.left + rect.width / 2;
          if (placeBefore) {
            range.setStartBefore(chip);
          } else {
            const nextSib = chip.nextSibling;
            if (
              nextSib &&
              nextSib.nodeType === Node.TEXT_NODE &&
              (nextSib.textContent === '\u00A0' || nextSib.textContent === ' ')
            ) {
              range.setStartAfter(nextSib);
            } else {
              range.setStartAfter(chip);
            }
          }
          range.collapse(true);
          return {
            range,
            caret: {
              left: (placeBefore ? rect.left - 2 : rect.right + 2) - wrapRect.left,
              top: rect.top - wrapRect.top,
              height: Math.max(18, rect.height),
            },
          };
        }
      }

      // 2) Fallback to exact text caret inside contentEditable using caretRangeFromPoint
      let range: Range | null = null;
      const docAny = document as Document & {
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
      };
      if (typeof docAny.caretRangeFromPoint === 'function') {
        const hit = docAny.caretRangeFromPoint(clientX, clientY);
        if (hit && editor.contains(hit.startContainer)) {
          const insideChip = (
            hit.startContainer.nodeType === Node.ELEMENT_NODE
              ? (hit.startContainer as HTMLElement)
              : hit.startContainer.parentElement
          )?.closest<HTMLElement>('.inline-doc-token');
          if (insideChip) {
            const rect = insideChip.getBoundingClientRect();
            const placeBefore = clientX < rect.left + rect.width / 2;
            const snapped = document.createRange();
            if (placeBefore) snapped.setStartBefore(insideChip);
            else snapped.setStartAfter(insideChip);
            snapped.collapse(true);
            return {
              range: snapped,
              caret: {
                left: (placeBefore ? rect.left - 2 : rect.right + 2) - wrapRect.left,
                top: rect.top - wrapRect.top,
                height: Math.max(18, rect.height),
              },
            };
          }
          range = hit;
        }
      }

      if (!range) {
        range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
      }

      const rects = range.getClientRects();
      const firstRect = rects.length > 0 ? rects[0]! : null;
      if (firstRect && firstRect.height > 0) {
        return {
          range,
          caret: {
            left: firstRect.left - wrapRect.left,
            top: firstRect.top - wrapRect.top,
            height: Math.max(18, firstRect.height),
          },
        };
      }
      const editorRect = editor.getBoundingClientRect();
      return {
        range,
        caret: {
          left: Math.max(4, Math.min(editorRect.width - 6, clientX - wrapRect.left)),
          top: Math.max(2, Math.min(editorRect.height - 20, clientY - wrapRect.top - 9)),
          height: 20,
        },
      };
    },
    []
  );

  const handleEditorDragStart = (e: React.DragEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-doc-remove]')) {
      e.preventDefault();
      return;
    }
    const tokenEl = target?.closest<HTMLElement>('.inline-doc-token[data-doc-id]');
    if (!tokenEl) return;
    const docId = tokenEl.getAttribute('data-doc-id');
    if (!docId) return;
    draggingDocIdRef.current = docId;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-litecode-doc-id', docId);
    e.dataTransfer.setData('text/plain', docMapRef.current.get(docId)?.name ?? '');
    requestAnimationFrame(() => tokenEl.classList.add('dragging'));
  };

  const handleEditorDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!draggingDocIdRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const resolved = resolveEditorDropPosition(e.clientX, e.clientY);
    if (resolved) {
      pendingDropRangeRef.current = resolved.range;
      setDropCaretPos(resolved.caret);
    }
  };

  const handleEditorDrop = (e: React.DragEvent<HTMLDivElement>) => {
    const draggedId =
      draggingDocIdRef.current || e.dataTransfer.getData('application/x-litecode-doc-id');
    if (!draggedId) return;
    e.preventDefault();
    e.stopPropagation();

    const editor = editorRef.current;
    const tokenEl = editor?.querySelector<HTMLElement>(
      `.inline-doc-token[data-doc-id="${CSS.escape(draggedId)}"]`
    );
    const resolved = resolveEditorDropPosition(e.clientX, e.clientY);
    const dropRange = resolved?.range ?? pendingDropRangeRef.current;

    if (editor && tokenEl && dropRange && editor.contains(dropRange.startContainer)) {
      // Place temporary anchor comment before removing token so DOM offsets stay 100% stable
      const anchor = document.createComment('litecode-doc-drop');
      const r = dropRange.cloneRange();
      r.collapse(true);
      r.insertNode(anchor);

      // Detach trailing spacer tied to the moved chip
      const oldNext = tokenEl.nextSibling;
      if (oldNext && oldNext.nodeType === Node.TEXT_NODE) {
        const txt = oldNext.textContent ?? '';
        if (txt === '\u00A0' || txt === ' ') {
          oldNext.parentNode?.removeChild(oldNext);
        } else if (txt.startsWith('\u00A0')) {
          oldNext.textContent = txt.slice(1);
        }
      }

      if (anchor.parentNode) {
        const spacer = document.createTextNode('\u00A0');
        anchor.parentNode.insertBefore(tokenEl, anchor);
        anchor.parentNode.insertBefore(spacer, anchor);
        anchor.parentNode.removeChild(anchor);

        const sel = window.getSelection();
        if (sel) {
          const caretAfter = document.createRange();
          caretAfter.setStartAfter(spacer);
          caretAfter.collapse(true);
          sel.removeAllRanges();
          sel.addRange(caretAfter);
          savedRangeRef.current = caretAfter.cloneRange();
        }
      }
      editor.focus();
      syncEditorState();
    }

    clearDocDragUi();
  };

  const insertDocTokensAtCursor = useCallback(
    (docs: AttachmentMeta[]) => {
      const editor = editorRef.current;
      if (!editor || docs.length === 0) return;
      editor.focus();

      const sel = window.getSelection();
      let range: Range;
      if (
        savedRangeRef.current &&
        editor.contains(savedRangeRef.current.commonAncestorContainer)
      ) {
        range = savedRangeRef.current.cloneRange();
      } else if (sel && sel.rangeCount > 0 && editor.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        range = sel.getRangeAt(0).cloneRange();
      } else {
        range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
      }

      range.deleteContents();

      let lastInserted: Node | null = null;
      for (const att of docs) {
        docMapRef.current.set(att.id, att);
        const tokenEl = createInlineDocTokenNode(att);
        const spacer = document.createTextNode('\u00A0');
        range.insertNode(spacer);
        range.insertNode(tokenEl);
        range.setStartAfter(spacer);
        range.collapse(true);
        lastInserted = spacer;
      }

      if (sel && lastInserted) {
        sel.removeAllRanges();
        sel.addRange(range);
        savedRangeRef.current = range.cloneRange();
      }
      if (guardError) onDismissGuardError();
      syncEditorState();
    },
    [guardError, onDismissGuardError, syncEditorState]
  );

  const routeImportedAttachments = useCallback(
    (items: AttachmentMeta[]) => {
      if (!items || items.length === 0) return;
      const incomingMedia: AttachmentMeta[] = [];
      const incomingDocs: AttachmentMeta[] = [];
      for (const att of items) {
        if (isMediaAttachment(att)) incomingMedia.push(att);
        else incomingDocs.push(att);
      }
      if (incomingMedia.length > 0) {
        setMediaAttachments((prev) => {
          const existingIds = new Set(prev.map((a) => a.id));
          const unique = incomingMedia.filter((a) => !existingIds.has(a.id));
          return unique.length > 0 ? [...prev, ...unique] : prev;
        });
        if (guardError) onDismissGuardError();
      }
      if (incomingDocs.length > 0) {
        insertDocTokensAtCursor(incomingDocs);
      }
    },
    [guardError, insertDocTokensAtCursor, onDismissGuardError]
  );

  // Refill composer when user clicks "Edit & Resend" on a past user bubble
  useEffect(() => {
    if (!draftOverride) return;
    const editor = editorRef.current;
    if (editor) {
      editor.innerHTML = '';
      docMapRef.current.clear();
      const restoredMedia: AttachmentMeta[] = [];
      const restoredDocs: AttachmentMeta[] = [];
      for (const att of draftOverride.attachments ?? []) {
        if (isMediaAttachment(att)) restoredMedia.push(att);
        else restoredDocs.push(att);
      }
      setMediaAttachments(restoredMedia);

      if (draftOverride.text) {
        editor.appendChild(document.createTextNode(draftOverride.text));
      }
      if (restoredDocs.length > 0) {
        for (const doc of restoredDocs) {
          if (!draftOverride.text.includes(doc.name)) {
            docMapRef.current.set(doc.id, doc);
            if (editor.childNodes.length > 0) editor.appendChild(document.createTextNode(' '));
            editor.appendChild(createInlineDocTokenNode(doc));
            editor.appendChild(document.createTextNode('\u00A0'));
          } else {
            docMapRef.current.set(doc.id, doc);
          }
        }
      }
      syncEditorState();
    }
    onConsumeDraftOverride?.();
    requestAnimationFrame(() => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      savedRangeRef.current = range.cloneRange();
    });
  }, [draftOverride, onConsumeDraftOverride, syncEditorState]);

  // Round-38 Item 3: Append file/image from right-click "+ 添加到对话" without clearing existing draft
  useEffect(() => {
    if (!injectedContext) return;
    if (injectedContext.attachments && injectedContext.attachments.length > 0) {
      routeImportedAttachments(injectedContext.attachments);
    } else if (injectedContext.fallbackRefText) {
      const editor = editorRef.current;
      if (editor) {
        editor.focus();
        const curText = (editor.textContent ?? '').replace(/\u00A0/g, ' ');
        const prefix = curText.length > 0 && !/\s$/.test(curText) ? ' ' : '';
        editor.appendChild(document.createTextNode(`${prefix}${injectedContext.fallbackRefText} `));
        syncEditorState();
      }
    }
    onConsumeInjectedContext?.();
    requestAnimationFrame(() => {
      editorRef.current?.focus();
    });
  }, [injectedContext, onConsumeInjectedContext, routeImportedAttachments, syncEditorState]);

  const updatePermPopoverPosition = useCallback(() => {
    const anchor = permRef.current;
    if (!anchor || typeof window === 'undefined') return;
    const rect = anchor.getBoundingClientRect();
    const measuredW = permPopoverRef.current?.offsetWidth || 300;
    const measuredH = permPopoverRef.current?.offsetHeight || 190;
    setPermPopoverPos(
      computeClampedPopoverPosition({
        anchorRect: rect,
        popoverWidth: measuredW,
        popoverHeight: measuredH,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        boundaryLeft: resolveCanvasBoundaryLeft(anchor),
        align: 'start',
        gap: 8,
        padding: 12,
      })
    );
  }, []);

  useLayoutEffect(() => {
    if (!permPresence.present) return;
    updatePermPopoverPosition();
    const rafId = requestAnimationFrame(updatePermPopoverPosition);
    const onReposition = () => updatePermPopoverPosition();
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    const canvas = permRef.current?.closest('.canvas-area') as HTMLElement | null;
    const ro =
      typeof ResizeObserver !== 'undefined' && canvas
        ? new ResizeObserver(onReposition)
        : null;
    if (ro && canvas) ro.observe(canvas);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
      ro?.disconnect();
    };
  }, [permPresence.present, permMenuOpen, updatePermPopoverPosition]);

  useEffect(() => {
    if (!permMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        permRef.current &&
        !permRef.current.contains(target) &&
        (!permPopoverRef.current || !permPopoverRef.current.contains(target))
      ) {
        setPermMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPermMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [permMenuOpen, setPermMenuOpen]);

  const extractEditorPayload = useCallback((): { text: string; docAttachments: AttachmentMeta[] } => {
    const editor = editorRef.current;
    if (!editor) return { text: '', docAttachments: [] };

    const parts: string[] = [];
    const docs: AttachmentMeta[] = [];
    const seenDocIds = new Set<string>();

    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push((node.textContent ?? '').replace(/\u00A0/g, ' '));
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as HTMLElement;
      if (el.classList.contains('inline-doc-token')) {
        const docId = el.getAttribute('data-doc-id');
        if (docId) {
          const att = docMapRef.current.get(docId);
          if (att) {
            if (!seenDocIds.has(att.id)) {
              seenDocIds.add(att.id);
              docs.push(att);
            }
            const prevChunk = parts[parts.length - 1] ?? '';
            if (prevChunk && !/[\s\n]$/.test(prevChunk)) {
              parts.push(' ');
            }
            parts.push(att.name);
          }
        }
        return;
      }
      if (el.tagName === 'BR') {
        parts.push('\n');
        return;
      }
      const isBlock = el.tagName === 'DIV' || el.tagName === 'P';
      if (isBlock && parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) {
        parts.push('\n');
      }
      for (const child of Array.from(el.childNodes)) {
        walk(child);
      }
    };

    for (const child of Array.from(editor.childNodes)) {
      walk(child);
    }

    const cleanText = parts.join('').replace(/[ \t]+\n/g, '\n').trim();
    return { text: cleanText, docAttachments: docs };
  }, []);

  const hasValidModel = Boolean(
    activeProviderId &&
      activeModelId &&
      providers.some((p) => p.id === activeProviderId && p.models.some((m) => m.id === activeModelId))
  );

  const handleSend = (mode: 'auto' | 'followup' | 'steer' = 'auto') => {
    const { text, docAttachments } = extractEditorPayload();
    const allAttachments = [...docAttachments, ...mediaAttachments];
    const activeComments = Array.isArray(reviewComments) ? reviewComments : [];
    if (!text && allAttachments.length === 0 && activeComments.length === 0) return;

    let finalText = text;
    if (activeComments.length > 0) {
      const reviewBlock = [
        '<code-review-comments>',
        ...activeComments.map(
          (c, i) =>
            `${i + 1}. \`${c.filePath}:${c.lineNumber}\`${c.codeLine ? ` (\`${c.codeLine}\`)` : ''}: ${c.comment}`
        ),
        '</code-review-comments>',
      ].join('\n');
      finalText = finalText ? `${reviewBlock}\n\n${finalText}` : `${reviewBlock}\n\n请按以上代码行内批注逐条修改。`;
    }

    if (!hasValidModel) {
      onSubmit(finalText, allAttachments, mode);
      return;
    }

    onSubmit(finalText, allAttachments, mode);
    if (editorRef.current) {
      editorRef.current.innerHTML = '';
    }
    docMapRef.current.clear();
    savedRangeRef.current = null;
    setMediaAttachments([]);
    setHasEditorContent(false);
    if (activeComments.length > 0) {
      onClearReviewComments?.();
    }
  };

  const handleImportFilesFromList = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    const localPaths: string[] = [];
    const fallbackFiles: File[] = [];
    const MAX_FALLBACK_WS_BYTES = 12 * 1024 * 1024;
    let rejectedOversize = false;

    for (const file of Array.from(files)) {
      const electronPath =
        window.liteAgentElectron?.getPathForFile?.(file) ||
        (file as File & { path?: string }).path ||
        '';
      if (electronPath && typeof electronPath === 'string' && electronPath.trim()) {
        localPaths.push(electronPath);
      } else if (file.size > MAX_FALLBACK_WS_BYTES) {
        rejectedOversize = true;
      } else {
        fallbackFiles.push(file);
      }
    }

    if (rejectedOversize) {
      onDropError?.(t('fileDropTooLarge'));
    }

    if (localPaths.length > 0) {
      try {
        const metas = await onImportLocalFiles(localPaths);
        routeImportedAttachments(metas);
      } catch (err) {
        onDropError?.(err instanceof Error ? err.message : t('fileDropTooLarge'));
      }
    }

    for (const file of fallbackFiles) {
      try {
        const meta = await onUploadAttachment(file);
        routeImportedAttachments([meta]);
      } catch (err) {
        onDropError?.(err instanceof Error ? err.message : t('fileDropTooLarge'));
      }
    }
  };

  const handleClickImportButton = async () => {
    saveSelectionRange();
    if (window.liteAgentElectron?.selectFiles) {
      const pickedPaths = await window.liteAgentElectron.selectFiles();
      if (Array.isArray(pickedPaths) && pickedPaths.length > 0) {
        try {
          const metas = await onImportLocalFiles(pickedPaths);
          routeImportedAttachments(metas);
        } catch {
          // ignore
        }
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Guard IME composition so pressing Enter while picking CJK characters never submits prematurely
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend(running && e.altKey ? 'steer' : 'auto');
      return;
    }

    // Crisp 1-keystroke Backspace deletion for atomic Electric Purple inline file tokens
    if (e.key === 'Backspace') {
      const sel = window.getSelection();
      const editor = editorRef.current;
      if (sel && sel.isCollapsed && sel.rangeCount > 0 && editor) {
        const range = sel.getRangeAt(0);
        const { startContainer, startOffset } = range;

        if (startContainer === editor && startOffset > 0) {
          const prev = editor.childNodes[startOffset - 1] ?? null;
          if (isDocTokenEl(prev)) {
            e.preventDefault();
            prev.remove();
            syncEditorState();
            return;
          }
        } else if (startContainer.nodeType === Node.TEXT_NODE) {
          const txt = startContainer.textContent ?? '';
          const prevSib = startContainer.previousSibling;
          if (startOffset === 0 && isDocTokenEl(prevSib)) {
            e.preventDefault();
            prevSib.remove();
            syncEditorState();
            return;
          }
          // If cursor sits right after the single trailing spacer following a token, delete both in one keystroke
          if (startOffset === 1 && /^[\s\u00A0]$/.test(txt) && isDocTokenEl(prevSib)) {
            e.preventDefault();
            prevSib.remove();
            startContainer.parentNode?.removeChild(startContainer);
            syncEditorState();
            return;
          }
        }
      }
    }

    // Symmetric forward Delete key for atomic inline file tokens
    if (e.key === 'Delete') {
      const sel = window.getSelection();
      const editor = editorRef.current;
      if (sel && sel.isCollapsed && sel.rangeCount > 0 && editor) {
        const range = sel.getRangeAt(0);
        const { startContainer, startOffset } = range;
        if (startContainer === editor && startOffset < editor.childNodes.length) {
          const next = editor.childNodes[startOffset] ?? null;
          if (isDocTokenEl(next)) {
            e.preventDefault();
            next.remove();
            syncEditorState();
            return;
          }
        } else if (
          startContainer.nodeType === Node.TEXT_NODE &&
          startOffset === (startContainer.textContent?.length ?? 0) &&
          isDocTokenEl(startContainer.nextSibling)
        ) {
          e.preventDefault();
          startContainer.nextSibling.remove();
          syncEditorState();
          return;
        }
      }
    }
  };

  const handleEditorPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      void handleImportFilesFromList(files);
      return;
    }
    const plain = e.clipboardData?.getData('text/plain');
    if (typeof plain === 'string') {
      e.preventDefault();
      document.execCommand('insertText', false, plain);
      syncEditorState();
    }
  };

  const queuedItems = [
    ...inbox.steer.map((m) => ({ ...m, kind: 'steer' as const })),
    ...inbox.followup.map((m) => ({ ...m, kind: 'followup' as const })),
  ];

  const canSubmit =
    hasEditorContent || mediaAttachments.length > 0 || (reviewComments?.length ?? 0) > 0;

  return (
    <div className={`composer-dock ${centered ? 'centered' : ''}`}>
      {guardError && (
        <div className="composer-guard-alert" role="alert">
          <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <AlertCircle size={15} strokeWidth={1.7} />
            <span>{guardError}</span>
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="btn-pill-primary"
              style={{ height: 26, fontSize: 12 }}
              onClick={() => {
                onDismissGuardError();
                onOpenModelSettings();
              }}
            >
              {t('goConfigureModel')}
            </button>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 24, height: 24, color: 'inherit' }}
              onClick={onDismissGuardError}
              aria-label={t('close')}
            >
              <X size={13} strokeWidth={1.7} />
            </button>
          </div>
        </div>
      )}

      {queuedItems.length > 0 && (
        <div className="queued-pills">
          {queuedItems.map((q) => (
            <span className="queued-pill" key={q.id}>
              <span>
                {q.kind === 'steer' ? t('queuedSteer') : t('queuedFollowup')}: {q.text.slice(0, 32)}
              </span>
              <button
                type="button"
                aria-label={t('cancelQueued')}
                onClick={() => onCancelQueued(q.id)}
              >
                <X size={12} strokeWidth={1.8} />
              </button>
            </span>
          ))}
        </div>
      )}

      <FloatingTodoBar todos={todos ?? []} running={running} />

      <div
        className={`omni-input-card ${dragActive ? 'drag-active' : ''}`}
        onDragOver={(e) => {
          if (draggingDocIdRef.current || draggingMediaIdRef.current) return;
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            setDragActive(true);
          }
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          if (draggingDocIdRef.current || draggingMediaIdRef.current) return;
          e.preventDefault();
          setDragActive(false);
          if (e.dataTransfer?.files?.length) {
            void handleImportFilesFromList(e.dataTransfer.files);
          }
        }}
      >
        {/* Hidden fallback file input for non-Electron browser preview */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={FILE_ACCEPT_ATTR}
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files?.length) {
              void handleImportFilesFromList(e.target.files);
            }
            e.target.value = '';
          }}
        />

        {/* Round-10 Morph 2: Top Media Attachment Preview Strip (48x48px thumbnails + 1px bottom divider) */}
        {mediaAttachments.length > 0 && (
          <div className="composer-media-tray" role="list" aria-label={t('importFiles')}>
            {mediaAttachments.map((att) => {
              const kind = getMediaKind(att);
              const src = att.previewDataUrl || att.mediaUrl || '';
              return (
                <div
                  className={`media-thumb-tile ${removingAttIds[att.id] ? 'removing' : ''} ${
                    mediaDropTarget?.id === att.id ? `drop-${mediaDropTarget.side}` : ''
                  }`}
                  key={att.id}
                  role="listitem"
                  draggable
                  onDragStart={(e) => {
                    draggingMediaIdRef.current = att.id;
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('application/x-litecode-media-id', att.id);
                  }}
                  onDragOver={(e) => {
                    if (!draggingMediaIdRef.current || draggingMediaIdRef.current === att.id) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const side = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                    setMediaDropTarget({ id: att.id, side });
                  }}
                  onDrop={(e) => {
                    const fromId = draggingMediaIdRef.current;
                    if (!fromId || fromId === att.id) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const side = mediaDropTarget?.id === att.id ? mediaDropTarget.side : 'before';
                    setMediaAttachments((prev) => {
                      const fromIdx = prev.findIndex((a) => a.id === fromId);
                      if (fromIdx === -1) return prev;
                      const next = prev.slice();
                      const [moved] = next.splice(fromIdx, 1);
                      const toIdx = next.findIndex((a) => a.id === att.id);
                      if (toIdx === -1) return prev;
                      next.splice(side === 'after' ? toIdx + 1 : toIdx, 0, moved!);
                      return next;
                    });
                    draggingMediaIdRef.current = null;
                    setMediaDropTarget(null);
                  }}
                  onDragEnd={() => {
                    draggingMediaIdRef.current = null;
                    setMediaDropTarget(null);
                  }}
                >
                  <button
                    type="button"
                    className="media-thumb-preview-btn"
                    aria-label={att.name}
                    onClick={() => {
                      if (!src) return;
                      onOpenMediaLightbox({
                        id: att.id,
                        name: att.name,
                        kind,
                        src,
                        mimeType: att.mimeType,
                        localPath: att.localPath,
                        dataUrl: att.previewDataUrl,
                        mediaUrl: att.mediaUrl,
                      });
                    }}
                  >
                    {kind === 'image' ? (
                      <img src={src} alt={att.name} className="media-thumb-img" />
                    ) : (
                      <>
                        <video
                          src={src}
                          muted
                          playsInline
                          preload="metadata"
                          className="media-thumb-video"
                        />
                        <span className="media-thumb-play-badge" aria-hidden="true">
                          <Play size={11} fill="currentColor" strokeWidth={0} />
                        </span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    className="media-thumb-remove-btn"
                    title={t('removeAttachment')}
                    aria-label={t('removeAttachment')}
                    onClick={(e) => {
                      e.stopPropagation();
                      setRemovingAttIds((prev) => ({ ...prev, [att.id]: true }));
                      setTimeout(() => {
                        setMediaAttachments((prev) => prev.filter((a) => a.id !== att.id));
                        setRemovingAttIds((prev) => {
                          const next = { ...prev };
                          delete next[att.id];
                          return next;
                        });
                      }, 145);
                    }}
                  >
                    <X size={10} strokeWidth={2.4} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Pending Diff Inline Line Review Comment Chips */}
        {reviewComments && reviewComments.length > 0 && (
          <div className="composer-review-tray" role="list" aria-label="Code review comments">
            {reviewComments.map((rc) => (
              <div key={rc.id} className="review-comment-chip" role="listitem" title={`${rc.filePath}:${rc.lineNumber} — ${rc.comment}`}>
                <span className="review-comment-loc">
                  {rc.displayName}:L{rc.lineNumber}
                </span>
                <span className="review-comment-text">{rc.comment}</span>
                <button
                  type="button"
                  className="review-comment-remove"
                  aria-label="Remove comment"
                  onClick={() => onRemoveReviewComment?.(rc.id)}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Rich inline editor supporting draggable tech-blue atomic file tokens */}
        <div className="omni-rich-editor-wrap" ref={editorWrapRef}>
          <div
            ref={editorRef}
            className={`omni-rich-editor ${centered ? 'centered' : ''}`}
            contentEditable
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            aria-label={t('composerPlaceholder')}
            data-placeholder={running ? t('composerRunningPlaceholder') : t('composerPlaceholder')}
            onMouseDown={(e) => {
              const removeBtn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-doc-remove]');
              if (removeBtn) {
                e.preventDefault();
                e.stopPropagation();
                const tokenEl = removeBtn.closest<HTMLElement>('.inline-doc-token');
                if (tokenEl) removeDocTokenNode(tokenEl);
              }
            }}
            onInput={() => {
              if (guardError) onDismissGuardError();
              syncEditorState();
              saveSelectionRange();
            }}
            onKeyUp={saveSelectionRange}
            onMouseUp={saveSelectionRange}
            onFocus={saveSelectionRange}
            onKeyDown={handleEditorKeyDown}
            onPaste={handleEditorPaste}
            onDragStart={handleEditorDragStart}
            onDragOver={handleEditorDragOver}
            onDrop={handleEditorDrop}
            onDragEnd={clearDocDragUi}
          />
          {dropCaretPos && (
            <div
              className="editor-drop-caret"
              aria-hidden="true"
              style={{
                left: dropCaretPos.left,
                top: dropCaretPos.top,
                height: dropCaretPos.height,
              }}
            />
          )}
        </div>

        {/* Round-10 Item 3: Bottom-left `+` File Import Trigger replaces legacy `无文件夹 v` */}
        <div className="omni-footer-row">
          <div className="omni-footer-left">
            <CrispTooltip label={t('importFiles')} sublabel={t('shortcutImport')} placement="top">
              <button
                type="button"
                className="composer-import-btn"
                aria-label={t('importFiles')}
                onMouseDown={(e) => {
                  // Preserve editor cursor range before opening native file dialog
                  e.preventDefault();
                  saveSelectionRange();
                }}
                onClick={() => void handleClickImportButton()}
              >
                <Plus size={16} strokeWidth={1.9} />
              </button>
            </CrispTooltip>

            <div className="mode-chip-wrap" ref={permRef}>
              <CrispTooltip
                label={t('shortcutPermission')}
                placement="top"
                disabled={permMenuOpen || permPresence.present}
              >
                <button
                  type="button"
                  className={`mode-chip inner-perm-chip ${permissionPreset === 'full' ? 'full' : permissionPreset === 'strict' ? 'strict' : ''}`}
                  aria-haspopup="menu"
                  aria-expanded={permMenuOpen}
                  onClick={() => togglePermMenu()}
                >
                {permissionPreset === 'full' ? (
                  <BrandShieldFullIcon size={14} strokeWidth={1.65} />
                ) : permissionPreset === 'strict' ? (
                  <ShieldAlert size={14} strokeWidth={1.65} />
                ) : (
                  <BrandShieldReviewIcon size={14} strokeWidth={1.65} />
                )}
                <span>
                  {permissionPreset === 'full'
                    ? t('permissionFull')
                    : permissionPreset === 'strict'
                      ? t('permissionStrict')
                      : t('permissionReview')}
                </span>
                <ChevronDown
                  size={13}
                  strokeWidth={1.5}
                  className={`caret-rotate ${permMenuOpen ? 'inverted' : ''}`}
                />
              </button>
              </CrispTooltip>

              {permPresence.present &&
                typeof document !== 'undefined' &&
                createPortal(
                  <div
                    ref={permPopoverRef}
                    className="perm-menu-popover composer-popover-portal"
                    data-state={permPresence.state}
                    onAnimationEnd={permPresence.onAnimationEnd}
                    style={{
                      position: 'fixed',
                      left: permPopoverPos?.left ?? 12,
                      ...(permPopoverPos?.placement === 'bottom'
                        ? { top: permPopoverPos.top, bottom: 'auto' }
                        : { bottom: permPopoverPos?.bottom ?? 72, top: 'auto' }),
                      right: 'auto',
                      zIndex: 1200,
                      visibility: permPopoverPos ? 'visible' : 'hidden',
                    }}
                    role="menu"
                  >
                    {(
                      [
                        {
                          preset: 'strict' as const,
                          title: t('permissionStrict'),
                          desc: t('permissionStrictDesc'),
                          icon: <ShieldAlert size={15} strokeWidth={1.65} />,
                        },
                        {
                          preset: 'review' as const,
                          title: t('permissionReview'),
                          desc: t('permissionReviewDesc'),
                          icon: <BrandShieldReviewIcon size={15} strokeWidth={1.65} />,
                        },
                        {
                          preset: 'full' as const,
                          title: t('permissionFull'),
                          desc: t('permissionFullDesc'),
                          icon: <BrandShieldFullIcon size={15} strokeWidth={1.65} />,
                        },
                      ]
                    ).map((opt) => {
                      const selected =
                        permissionPreset === opt.preset ||
                        (opt.preset === 'review' && permissionPreset === 'custom');
                      return (
                        <button
                          key={opt.preset}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          className={`perm-menu-option ${selected ? 'selected' : ''}`}
                          onClick={() => {
                            onSelectPermissionPreset(opt.preset);
                            setPermMenuOpen(false);
                          }}
                        >
                          <span className="perm-menu-left">
                            <span className="perm-menu-icon">{opt.icon}</span>
                            <span className="perm-menu-copy">
                              <span className="perm-menu-title">{opt.title}</span>
                              <span className="perm-menu-desc">{opt.desc}</span>
                            </span>
                          </span>
                          {selected && (
                            <span className="perm-menu-check">
                              <Check size={14} strokeWidth={2} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>,
                  document.body
                )}
            </div>

            {permissionNotice && (
              <span className="perm-deferred-hint" role="status" aria-live="polite">
                {permissionNotice}
              </span>
            )}
          </div>

          <div className="omni-footer-right">
            <ContextUsageRing
              tokenMeter={tokenMeter}
              activeModelContextWindow={
                providers
                  .find((p) => p.id === activeProviderId)
                  ?.models.find((m) => m.id === activeModelId)?.contextWindow ?? null
              }
            />

            <CompositeStatusTrigger
              providers={providers}
              activeProviderId={activeProviderId}
              activeModelId={activeModelId}
              reasoningEffort={reasoningEffort}
              onSelectModel={onSelectModel}
              onSelectEffort={onSelectEffort}
              onSelectContextWindow={onSelectContextWindow}
              onScanProvider={onScanProvider}
              onOpenModelSettings={onOpenModelSettings}
            />

            {running && canSubmit && (
              <button
                type="button"
                className="btn-pill-secondary"
                onClick={() => handleSend('steer')}
              >
                {t('steerNow')}
              </button>
            )}

            {/* Round-18 Section 4(1) + Round-22 Section 3: Morphing Send <-> Stop button with CrispTooltip */}
            {(() => {
              const isStopMode = running && !canSubmit;
              return (
                <CrispTooltip
                  label={isStopMode ? t('stopRun') : t('send')}
                  sublabel={isStopMode ? t('shortcutStop') : t('shortcutSend')}
                  placement="top"
                >
                  <button
                    type="button"
                    className={`submit-icon-btn ${isStopMode ? 'stop' : ''}`}
                    disabled={!isStopMode && !canSubmit}
                    aria-label={isStopMode ? t('stopRun') : t('send')}
                    onClick={() => {
                      if (isStopMode) onCancel();
                      else handleSend(running ? 'followup' : 'auto');
                    }}
                  >
                    <span
                      className={`submit-icon-layer ${isStopMode ? 'hidden' : 'visible'}`}
                      aria-hidden={isStopMode}
                    >
                      <ArrowUp size={15} strokeWidth={1.9} />
                    </span>
                    <span
                      className={`submit-icon-layer ${isStopMode ? 'visible' : 'hidden'}`}
                      aria-hidden={!isStopMode}
                    >
                      <Square size={11.5} fill="currentColor" strokeWidth={0} />
                    </span>
                  </button>
                </CrispTooltip>
              );
            })()}
          </div>
        </div>
      </div>
    </div>
  );
});
