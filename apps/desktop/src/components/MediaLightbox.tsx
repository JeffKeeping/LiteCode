import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, Minus, Plus, X } from 'lucide-react';
import { useI18n } from '../i18n';

export interface LightboxMediaItem {
  id: string;
  name: string;
  kind: 'image' | 'video';
  src: string;
  mimeType: string;
  localPath?: string;
  dataUrl?: string;
  mediaUrl?: string;
}

interface MediaLightboxProps {
  item: LightboxMediaItem | null;
  onClose: () => void;
}

const MIN_ZOOM = 25;
const MAX_ZOOM = 400;
const ZOOM_STEP = 25;

/**
 * Round-10 Item 2 (Morph 2): Full-Screen Dark-Scrim Media Lightbox
 * - Top-right quick actions: Copy, Download/Save, Close (×)
 * - Centered HD image with smooth zoom (25%–400%), mouse-wheel zoom, drag-to-pan, double-click zoom toggle
 * - Playable HTML5 <video controls> for imported video clips
 * - Bottom centered floating zoom control pill (- / 100% / +)
 * - Esc key & dark scrim click dismiss immediately
 */
export const MediaLightbox: React.FC<MediaLightboxProps> = ({ item, onClose }) => {
  const { t } = useI18n();
  const [zoom, setZoom] = useState(100);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragOriginRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  const requestAnimatedClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setClosing(false);
      onClose();
    }, 150);
  }, [closing, onClose]);

  useEffect(() => {
    setClosing(false);
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [item?.id, item?.src]);

  // Round-11 Item 4: Release decoded HTML5 video buffers immediately on lightbox close/switch
  useEffect(() => {
    const vid = videoRef.current;
    return () => {
      if (vid) {
        try {
          vid.pause();
          vid.removeAttribute('src');
          vid.load();
        } catch {
          // ignore
        }
      }
    };
  }, [item?.id, item?.src]);

  useEffect(() => {
    setZoom(100);
    setPan({ x: 0, y: 0 });
    setCopied(false);
    setSaved(false);
  }, [item?.id, item?.src]);

  const clampZoom = useCallback((next: number) => {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(next)));
    if (clamped <= 100) {
      setPan({ x: 0, y: 0 });
    }
    return clamped;
  }, []);

  const zoomIn = useCallback(() => setZoom((z) => clampZoom(z + ZOOM_STEP)), [clampZoom]);
  const zoomOut = useCallback(() => setZoom((z) => clampZoom(z - ZOOM_STEP)), [clampZoom]);
  const resetZoom = useCallback(() => {
    setZoom(100);
    setPan({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    if (!item) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        requestAnimatedClose();
      } else if (item.kind === 'image') {
        if (e.key === '+' || e.key === '=') {
          e.preventDefault();
          zoomIn();
        } else if (e.key === '-' || e.key === '_') {
          e.preventDefault();
          zoomOut();
        } else if (e.key === '0') {
          e.preventDefault();
          resetZoom();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [item, requestAnimatedClose, zoomIn, zoomOut, resetZoom]);

  const handleCopy = async () => {
    if (!item) return;
    try {
      if (item.kind === 'image' && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        const resp = await fetch(item.src);
        const blob = await resp.blob();
        let copyBlob = blob;
        // Chromium ClipboardItem reliably supports image/png; convert JPEG/WebP via offscreen canvas
        if (blob.type !== 'image/png') {
          const bitmap = await createImageBitmap(blob);
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext('2d');
          ctx?.drawImage(bitmap, 0, 0);
          const pngBlob = await new Promise<Blob | null>((res) =>
            canvas.toBlob((b) => res(b), 'image/png')
          );
          if (pngBlob) copyBlob = pngBlob;
        }
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': copyBlob })]);
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
        return;
      }
    } catch {
      // Fallback to copying local path or filename
    }
    try {
      await navigator.clipboard?.writeText(item.localPath || item.name);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleSave = async () => {
    if (!item) return;
    if (window.liteAgentElectron?.saveAttachmentCopy) {
      const res = await window.liteAgentElectron.saveAttachmentCopy({
        sourcePath: item.localPath,
        dataUrl: item.dataUrl,
        mediaUrl: item.mediaUrl || item.src,
        defaultName: item.name,
      });
      if (res?.saved) {
        setSaved(true);
        setTimeout(() => setSaved(false), 1600);
      }
      return;
    }
    // Browser fallback download
    const a = document.createElement('a');
    a.href = item.src;
    a.download = item.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setSaved(true);
    setTimeout(() => setSaved(false), 1600);
  };

  if (!item) return null;

  return (
    <div
      className={`media-lightbox-scrim ${closing ? 'closing' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={item.name}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestAnimatedClose();
      }}
      onWheel={(e) => {
        if (item.kind !== 'image') return;
        e.preventDefault();
        const delta = e.deltaY < 0 ? 15 : -15;
        setZoom((z) => clampZoom(z + delta));
      }}
    >
      {/* Top Bar: Left filename caption, Right quick action buttons (Copy / Save / Close) */}
      <div className="media-lightbox-topbar" onMouseDown={(e) => e.stopPropagation()}>
        <div className="media-lightbox-title" title={item.localPath || item.name}>
          {item.name}
        </div>
        <div className="media-lightbox-actions">
          <button
            type="button"
            className={`media-lightbox-btn ${copied ? 'active' : ''}`}
            title={copied ? t('lightboxCopied') : t('lightboxCopy')}
            aria-label={copied ? t('lightboxCopied') : t('lightboxCopy')}
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={16} strokeWidth={2} /> : <Copy size={16} strokeWidth={1.7} />}
          </button>
          <button
            type="button"
            className={`media-lightbox-btn ${saved ? 'active' : ''}`}
            title={saved ? t('lightboxSaved') : t('lightboxSave')}
            aria-label={saved ? t('lightboxSaved') : t('lightboxSave')}
            onClick={() => void handleSave()}
          >
            {saved ? <Check size={16} strokeWidth={2} /> : <Download size={16} strokeWidth={1.7} />}
          </button>
          <button
            type="button"
            className="media-lightbox-btn"
            title={t('close')}
            aria-label={t('close')}
            onClick={requestAnimatedClose}
          >
            <X size={17} strokeWidth={1.85} />
          </button>
        </div>
      </div>

      {/* Centered HD Viewport */}
      <div
        className="media-lightbox-stage"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            requestAnimatedClose();
          }
        }}
        onMouseMove={(e) => {
          if (!dragging || !dragOriginRef.current) return;
          const dx = e.clientX - dragOriginRef.current.x;
          const dy = e.clientY - dragOriginRef.current.y;
          setPan({ x: dragOriginRef.current.panX + dx, y: dragOriginRef.current.panY + dy });
        }}
        onMouseUp={() => {
          setDragging(false);
          dragOriginRef.current = null;
        }}
        onMouseLeave={() => {
          setDragging(false);
          dragOriginRef.current = null;
        }}
      >
        {item.kind === 'image' ? (
          <img
            src={item.src}
            alt={item.name}
            draggable={false}
            className={`media-lightbox-image ${zoom > 100 ? (dragging ? 'grabbing' : 'grabbable') : ''} ${dragging ? 'dragging' : ''}`}
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom / 100})`,
            }}
            onMouseDown={(e) => {
              e.stopPropagation();
              if (zoom > 100) {
                setDragging(true);
                dragOriginRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
              }
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (zoom === 100) setZoom(200);
              else resetZoom();
            }}
          />
        ) : (
          <video
            ref={videoRef}
            src={item.src}
            controls
            autoPlay
            playsInline
            className="media-lightbox-video"
            onMouseDown={(e) => e.stopPropagation()}
          />
        )}
      </div>

      {/* Bottom Floating Zoom Control Pill (Images) */}
      {item.kind === 'image' && (
        <div
          className="media-lightbox-zoom-pill"
          role="group"
          aria-label={t('lightboxZoomControls')}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="media-lightbox-zoom-btn"
            disabled={zoom <= MIN_ZOOM}
            title={t('lightboxZoomOut')}
            aria-label={t('lightboxZoomOut')}
            onClick={zoomOut}
          >
            <Minus size={14} strokeWidth={1.9} />
          </button>
          <button
            type="button"
            className="media-lightbox-zoom-pct"
            title={t('lightboxResetZoom')}
            onClick={resetZoom}
          >
            {zoom}%
          </button>
          <button
            type="button"
            className="media-lightbox-zoom-btn"
            disabled={zoom >= MAX_ZOOM}
            title={t('lightboxZoomIn')}
            aria-label={t('lightboxZoomIn')}
            onClick={zoomIn}
          >
            <Plus size={14} strokeWidth={1.9} />
          </button>
        </div>
      )}
    </div>
  );
};
