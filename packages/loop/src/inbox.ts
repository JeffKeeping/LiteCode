import crypto from 'node:crypto';
import type { JsonlSessionStore } from '@lite-agent/session';

export interface InboxMessage {
  id: string;
  text: string;
  queue: 'followup' | 'steer';
  createdAt: number;
}

/**
 * Dual-queue persistent Inbox with wakeRequested latch to eliminate lost-wakeup races
 * during cancel convergence, persisting every splice via agent/inbox/spliced events.
 */
export class DualQueueInbox {
  private readonly followupQueue: InboxMessage[] = [];
  private readonly steerQueue: InboxMessage[] = [];
  private readonly sessionId: string;
  private readonly store: JsonlSessionStore;
  private _wakeRequested = false;
  private wakeCallback?: () => void;

  constructor(sessionId: string, store: JsonlSessionStore, onWake?: () => void) {
    this.sessionId = sessionId;
    this.store = store;
    this.wakeCallback = onWake;
  }

  get wakeRequested(): boolean {
    return this._wakeRequested;
  }

  consumeWakeLatch(): boolean {
    const val = this._wakeRequested;
    this._wakeRequested = false;
    return val;
  }

  /**
   * Queues a message into next-turn FIFO and wakes the driver.
   */
  followup(text: string): InboxMessage {
    const msg: InboxMessage = {
      id: `inb_${crypto.randomBytes(4).toString('hex')}`,
      text,
      queue: 'followup',
      createdAt: Date.now(),
    };
    this.followupQueue.push(msg);
    this.persistSplice();
    this.requestWake();
    return msg;
  }

  /**
   * Queues a steering message into next-step and wakes immediately to steer at next step boundary.
   */
  steer(text: string): InboxMessage {
    const msg: InboxMessage = {
      id: `inb_${crypto.randomBytes(4).toString('hex')}`,
      text,
      queue: 'steer',
      createdAt: Date.now(),
    };
    this.steerQueue.push(msg);
    this.persistSplice();
    this.requestWake();
    return msg;
  }

  /**
   * Injects context into next-step WITHOUT waking the driver (piggybacks on next natural step).
   */
  inject(text: string): InboxMessage {
    const msg: InboxMessage = {
      id: `inb_${crypto.randomBytes(4).toString('hex')}`,
      text,
      queue: 'steer',
      createdAt: Date.now(),
    };
    this.steerQueue.push(msg);
    this.persistSplice();
    return msg;
  }

  edit(id: string, newText: string): boolean {
    const target =
      this.followupQueue.find((m) => m.id === id) ?? this.steerQueue.find((m) => m.id === id);
    if (!target) return false;
    target.text = newText;
    this.persistSplice();
    return true;
  }

  cancel(id: string): boolean {
    const fIdx = this.followupQueue.findIndex((m) => m.id === id);
    if (fIdx >= 0) {
      this.followupQueue.splice(fIdx, 1);
      this.persistSplice();
      return true;
    }
    const sIdx = this.steerQueue.findIndex((m) => m.id === id);
    if (sIdx >= 0) {
      this.steerQueue.splice(sIdx, 1);
      this.persistSplice();
      return true;
    }
    return false;
  }

  drainSteer(): InboxMessage[] {
    if (this.steerQueue.length === 0) return [];
    const items = this.steerQueue.splice(0, this.steerQueue.length);
    this.persistSplice();
    return items;
  }

  shiftFollowup(): InboxMessage | undefined {
    const item = this.followupQueue.shift();
    if (item) this.persistSplice();
    return item;
  }

  snapshot(): { followup: InboxMessage[]; steer: InboxMessage[] } {
    return {
      followup: this.followupQueue.map((m) => ({ ...m })),
      steer: this.steerQueue.map((m) => ({ ...m })),
    };
  }

  private requestWake(): void {
    this._wakeRequested = true;
    this.wakeCallback?.();
  }

  private persistSplice(): void {
    this.store.append(this.sessionId, {
      type: 'agent/inbox/spliced',
      source: 'system',
      payload: {
        followup: this.followupQueue.map((m) => ({ id: m.id, text: m.text, createdAt: m.createdAt })),
        steer: this.steerQueue.map((m) => ({ id: m.id, text: m.text, createdAt: m.createdAt })),
      },
    });
  }
}
