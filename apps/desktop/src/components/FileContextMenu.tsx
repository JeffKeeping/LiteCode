import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Maximize2,
  PanelRight,
  Plus,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { clampContextMenuPosition } from '../utils/imageTransform';
import type { DiffDrawerTarget } from './DiffInspectorDrawer';

export interface FileContextTarget {
  filePath: string;
  displayName: string;
  isImage?: boolean;
  mimeType?: string;
  dataUrl?: string;
  mediaUrl?: string;
  width?: number;
  height?: number;
  diffTarget?: DiffDrawerTarget;
  resolvedPath?: string;
  existsOnDisk?: boolean;
  statLoaded?: boolean;
}

export interface FileContextMenuState {
  x: number;
  y: number;
  target: FileContextTarget;
}

interface FileContextMenuProps {
  menu: FileContextMenuState | null;
  onClose: () => void;
  onOpenInSidebar: (target: FileContextTarget) => void;
  onOpenInModal: (target: FileContextTarget) => void;
  onShowInFolder: (target: FileContextTarget) => void;
  onOpenWithDefaultApp: (target: FileContextTarget) => void;
  onCopyFilePath: (target: FileContextTarget) => void;
  onSaveAs: (target: FileContextTarget) => void;
  onAddToChat: (target: FileContextTarget) => void;
}

/**
 * Round-38 Item 3: Desktop-grade 7-action right-click context menu for all blue file/image links.
 * Mounted at top-level via `createPortal(..., document.body)` with viewport edge clamping.
 */
export const FileContextMenu: React.FC<FileContextMenuProps> = ({
  menu,
  onClose,
  onOpenInSidebar,
  onOpenInModal,
  onShowInFolder,
  onOpenWithDefaultApp,
  onCopyFilePath,
  onSaveAs,
  onAddToChat,
}) => {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!menu || typeof window === 'undefined') {
      setPos(null);
      return;
    }
    const measureAndClamp = () => {
      const w = menuRef.current?.offsetWidth || 196;
      const h = menuRef.current?.offsetHeight || 256;
      setPos(
        clampContextMenuPosition({
          x: menu.x,
          y: menu.y,
          menuWidth: w,
          menuHeight: h,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          padding: 12,
        })
      );
    };
    measureAndClamp();
    const raf = requestAnimationFrame(measureAndClamp);
    return () => cancelAnimationFrame(raf);
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onDismiss = () => onClose();
    document.addEventListener('mousedown', onDocMouseDown, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onDismiss);
    window.addEventListener('resize', onDismiss);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown, true);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('resize', onDismiss);
    };
  }, [menu, onClose]);

  if (!menu || typeof document === 'undefined') return null;

  const { target } = menu;
  const hasCachedContent = Boolean(
    target.dataUrl ||
      target.mediaUrl ||
      target.diffTarget?.after ||
      target.diffTarget?.before ||
      target.diffTarget?.deferredDiffEventId
  );
  const diskConfirmedMissing = target.statLoaded === true && target.existsOnDisk === false;
  const canOpenPreview = !diskConfirmedMissing || hasCachedContent;
  const canOpenDisk = !diskConfirmedMissing;
  const canSaveAs = !diskConfirmedMissing || hasCachedContent;

  const runAndClose = (fn: (tgt: FileContextTarget) => void) => {
    onClose();
    fn(target);
  };

  return createPortal(
    <div
      ref={menuRef}
      className="file-context-menu"
      role="menu"
      aria-label={target.displayName}
      style={{
        position: 'fixed',
        left: pos?.left ?? menu.x,
        top: pos?.top ?? menu.y,
        zIndex: 1300,
        visibility: pos ? 'visible' : 'hidden',
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        className="file-context-menu-item"
        disabled={!canOpenPreview}
        onClick={() => runAndClose(onOpenInSidebar)}
      >
        <PanelRight size={14} strokeWidth={1.65} className="file-context-menu-icon" />
        <span>{t('ctxOpenInSidebar')}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="file-context-menu-item"
        disabled={!canOpenPreview}
        onClick={() => runAndClose(onOpenInModal)}
      >
        <Maximize2 size={14} strokeWidth={1.65} className="file-context-menu-icon" />
        <span>{t('ctxOpenInModal')}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="file-context-menu-item"
        disabled={!canOpenDisk}
        onClick={() => runAndClose(onShowInFolder)}
      >
        <FolderOpen size={14} strokeWidth={1.65} className="file-context-menu-icon" />
        <span>{t('ctxShowInFolder')}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="file-context-menu-item"
        disabled={!canOpenDisk}
        onClick={() => runAndClose(onOpenWithDefaultApp)}
      >
        <ExternalLink size={14} strokeWidth={1.65} className="file-context-menu-icon" />
        <span>{t('ctxOpenWithDefaultApp')}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="file-context-menu-item"
        onClick={() => runAndClose(onCopyFilePath)}
      >
        <Copy size={14} strokeWidth={1.65} className="file-context-menu-icon" />
        <span>{t('ctxCopyFilePath')}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        className="file-context-menu-item"
        disabled={!canSaveAs}
        onClick={() => runAndClose(onSaveAs)}
      >
        <Download size={14} strokeWidth={1.65} className="file-context-menu-icon" />
        <span>{t('ctxSaveAs')}</span>
      </button>

      <div className="file-context-menu-divider" role="separator" />

      <button
        type="button"
        role="menuitem"
        className="file-context-menu-item"
        onClick={() => runAndClose(onAddToChat)}
      >
        <Plus size={14} strokeWidth={1.8} className="file-context-menu-icon" />
        <span>{t('ctxAddToChat')}</span>
      </button>
    </div>,
    document.body
  );
};
