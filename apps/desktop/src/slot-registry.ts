import type React from 'react';

export type SlotName = 'inspector.panel' | 'settings.section' | 'sidebar.footer';

export interface UiSlotContribution {
  id: string;
  slot: SlotName;
  title: string;
  order?: number;
  render: (context: Record<string, unknown>) => React.ReactNode;
}

/**
 * Frontend SlotRegistry allowing plugins to extend Inspector panels
 * and Settings Modal sections without touching core shell code.
 */
class SlotRegistryImpl {
  private readonly items = new Map<string, UiSlotContribution>();
  private readonly listeners = new Set<() => void>();

  register(contribution: UiSlotContribution): () => void {
    this.items.set(contribution.id, contribution);
    this.notify();
    return () => {
      this.items.delete(contribution.id);
      this.notify();
    };
  }

  getSlot(slot: SlotName): UiSlotContribution[] {
    return Array.from(this.items.values())
      .filter((c) => c.slot === slot)
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    for (const fn of this.listeners) fn();
  }
}

export const slotRegistry = new SlotRegistryImpl();
