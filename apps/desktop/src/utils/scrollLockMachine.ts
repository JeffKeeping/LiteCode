/**
 * Round-28 (OpenCode-inspired Zero-Allocation Pure Scroll State Machine):
 * Replaces scattered boolean/timestamp refs with a deterministic pure `(state, event) => { state, effects }`
 * finite state machine using pre-frozen resting states so high-frequency scroll/wheel events allocate nothing.
 */

export type ScrollLockState =
  | { readonly mode: 'pinned'; readonly showJumpButton: false; readonly upwardLockUntil: 0 }
  | { readonly mode: 'detached'; readonly showJumpButton: true; readonly upwardLockUntil: number }
  | { readonly mode: 'programmatic'; readonly showJumpButton: boolean; readonly upwardLockUntil: number };

export type ScrollLockEvent =
  | { readonly type: 'session.switched' }
  | { readonly type: 'wheel.up'; readonly now: number; readonly hasOverflow: boolean }
  | {
      readonly type: 'scroll.moved';
      readonly now: number;
      readonly curTop: number;
      readonly prevTop: number;
      readonly distanceFromBottom: number;
    }
  | { readonly type: 'programmatic.start'; readonly now: number; readonly lockMs: number; readonly showJump?: boolean }
  | { readonly type: 'programmatic.end'; readonly pinnedAfter?: boolean };

export type ScrollLockEffect = 'cancel-smooth-scroll' | 'schedule-scroll-bottom';

export interface ScrollLockTransition {
  readonly state: ScrollLockState;
  readonly effects: readonly ScrollLockEffect[];
}

const NO_EFFECTS: readonly ScrollLockEffect[] = Object.freeze([]);
const CANCEL_SMOOTH: readonly ScrollLockEffect[] = Object.freeze(['cancel-smooth-scroll']);
const SCHEDULE_BOTTOM: readonly ScrollLockEffect[] = Object.freeze(['schedule-scroll-bottom']);

export const PINNED_STATE: ScrollLockState = Object.freeze({
  mode: 'pinned',
  showJumpButton: false,
  upwardLockUntil: 0,
});

const DETACHED_NO_LOCK: ScrollLockState = Object.freeze({
  mode: 'detached',
  showJumpButton: true,
  upwardLockUntil: 0,
});

export function canAutoPinScroll(state: ScrollLockState, now: number): boolean {
  return state.mode === 'pinned' && now >= state.upwardLockUntil;
}

export function transitionScrollLock(
  state: ScrollLockState,
  event: ScrollLockEvent
): ScrollLockTransition {
  switch (event.type) {
    case 'session.switched':
      return { state: PINNED_STATE, effects: SCHEDULE_BOTTOM };

    case 'wheel.up': {
      const effects = state.mode === 'programmatic' ? CANCEL_SMOOTH : NO_EFFECTS;
      if (!event.hasOverflow) {
        return state.mode === 'programmatic'
          ? { state: PINNED_STATE, effects }
          : { state, effects };
      }
      return {
        state: {
          mode: 'detached',
          showJumpButton: true,
          upwardLockUntil: event.now + 450,
        },
        effects,
      };
    }

    case 'scroll.moved': {
      if (state.mode === 'programmatic') {
        return { state, effects: NO_EFFECTS };
      }
      // Upward movement immediately detaches auto-scroll
      if (event.curTop < event.prevTop - 1) {
        if (state.mode === 'detached' && state.upwardLockUntil <= event.now) {
          return { state: DETACHED_NO_LOCK, effects: NO_EFFECTS };
        }
        return {
          state: state.mode === 'detached' ? state : DETACHED_NO_LOCK,
          effects: NO_EFFECTS,
        };
      }
      // Honor cooldown immediately after an upward wheel gesture
      if (event.now < state.upwardLockUntil) {
        return { state, effects: NO_EFFECTS };
      }
      if (event.curTop > event.prevTop && event.distanceFromBottom <= 24) {
        return { state: PINNED_STATE, effects: NO_EFFECTS };
      }
      if (event.distanceFromBottom > 48) {
        return {
          state: state.mode === 'detached' ? state : DETACHED_NO_LOCK,
          effects: NO_EFFECTS,
        };
      }
      return { state, effects: NO_EFFECTS };
    }

    case 'programmatic.start':
      return {
        state: {
          mode: 'programmatic',
          showJumpButton: event.showJump ?? true,
          upwardLockUntil: event.now + Math.max(event.lockMs + 400, 1100),
        },
        effects: NO_EFFECTS,
      };

    case 'programmatic.end':
      return {
        state: event.pinnedAfter ? PINNED_STATE : DETACHED_NO_LOCK,
        effects: NO_EFFECTS,
      };
  }
}
