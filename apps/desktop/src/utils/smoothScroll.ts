/**
 * Round-21 Item 2: Physics-based rAF Ease-In-Out Smooth Scroll Controller
 * - Symmetrical slow-start, smooth-cruise, slow-stop curve (`easeInOutCubic`)
 * - Distance-aware duration clamped between 340ms (short jumps) and 520ms (long jumps)
 * - Immediately interruptible by user wheel, touch, pointer, or keyboard scroll input
 * - Respects in-app `[data-reduce-motion="true"]` preference
 */

export function easeInOutCubic(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

export function computeSmoothScrollDuration(distancePx: number): number {
  const abs = Math.abs(distancePx);
  if (abs <= 240) return 340;
  if (abs >= 1800) return 520;
  const ratio = (abs - 240) / (1800 - 240);
  return Math.round(340 + ratio * (520 - 340));
}

interface ActiveScrollJob {
  cancel: (interrupted: boolean) => void;
}

const activeJobs = new WeakMap<HTMLElement, ActiveScrollJob>();

export function cancelSmoothScroll(container: HTMLElement | null | undefined): void {
  if (!container) return;
  const existing = activeJobs.get(container);
  if (existing) {
    existing.cancel(true);
  }
}

export interface SmoothScrollOptions {
  durationMs?: number;
  onStart?: () => void;
  onEnd?: (interrupted: boolean) => void;
}

export function smoothScrollTo(
  container: HTMLElement,
  rawTargetTop: number,
  options: SmoothScrollOptions = {}
): () => void {
  // Immediately abort any running animation on this container
  cancelSmoothScroll(container);

  const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const targetTop = Math.max(0, Math.min(maxScrollTop, rawTargetTop));
  const startTop = container.scrollTop;
  const delta = targetTop - startTop;

  const reduceMotion =
    typeof document !== 'undefined' &&
    document.documentElement.getAttribute('data-reduce-motion') === 'true';

  if (reduceMotion || Math.abs(delta) < 1.5) {
    options.onStart?.();
    container.scrollTop = targetTop;
    options.onEnd?.(false);
    return () => {};
  }

  const duration = options.durationMs ?? computeSmoothScrollDuration(delta);
  let rafId: number | null = null;
  let finished = false;
  const startTime = performance.now();

  const cleanupListeners = () => {
    container.removeEventListener('wheel', onUserInterrupt);
    container.removeEventListener('touchstart', onUserInterrupt);
    container.removeEventListener('pointerdown', onUserInterrupt);
    window.removeEventListener('keydown', onScrollKeyInterrupt);
  };

  const finish = (interrupted: boolean) => {
    if (finished) return;
    finished = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    cleanupListeners();
    if (activeJobs.get(container)?.cancel === cancel) {
      activeJobs.delete(container);
    }
    options.onEnd?.(interrupted);
  };

  const cancel = (interrupted = true) => {
    finish(interrupted);
  };

  const onUserInterrupt = () => {
    finish(true);
  };

  const onScrollKeyInterrupt = (e: KeyboardEvent) => {
    if (
      e.key === 'PageUp' ||
      e.key === 'PageDown' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowDown' ||
      e.key === 'Home' ||
      e.key === 'End'
    ) {
      finish(true);
    }
  };

  activeJobs.set(container, { cancel });
  options.onStart?.();

  container.addEventListener('wheel', onUserInterrupt, { passive: true });
  container.addEventListener('touchstart', onUserInterrupt, { passive: true });
  container.addEventListener('pointerdown', onUserInterrupt, { passive: true });
  window.addEventListener('keydown', onScrollKeyInterrupt, { passive: true });

  const step = (now: number) => {
    if (finished) return;
    const elapsed = now - startTime;
    const progress = Math.min(1, Math.max(0, elapsed / duration));
    const eased = easeInOutCubic(progress);
    container.scrollTop = startTop + delta * eased;

    if (progress >= 1) {
      container.scrollTop = targetTop;
      finish(false);
      return;
    }
    rafId = requestAnimationFrame(step);
  };

  rafId = requestAnimationFrame(step);
  return () => cancel(true);
}
