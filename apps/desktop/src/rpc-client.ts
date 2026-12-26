type PushHandler = (msg: any) => void;
type StatusHandler = (connected: boolean) => void;

export class LiteAgentRpcClient {
  private ws: WebSocket | null = null;
  private url: string;
  private nextId = 1;
  private readonly pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private readonly pushHandlers = new Set<PushHandler>();
  private readonly statusHandlers = new Set<StatusHandler>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedManually = false;

  constructor(url = 'ws://127.0.0.1:17321') {
    this.url = url;
  }

  async connect(overrideUrl?: string): Promise<void> {
    if (overrideUrl) this.url = overrideUrl;
    this.closedManually = false;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      let resolved = false;

      ws.onopen = () => {
        resolved = true;
        this.emitStatus(true);
        resolve();
      };

      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(String(ev.data));
          if (data.push) {
            for (const h of this.pushHandlers) h(data.push);
            return;
          }
          const slot = this.pending.get(data.id);
          if (slot) {
            this.pending.delete(data.id);
            if (data.ok) slot.resolve(data.result);
            else slot.reject(new Error(data.error || 'RPC call failed'));
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onerror = () => {
        if (!resolved) {
          resolved = true;
          reject(new Error(`Unable to connect to Lite Agent Host RPC at ${this.url}`));
        }
      };

      ws.onclose = () => {
        this.emitStatus(false);
        for (const [id, slot] of this.pending.entries()) {
          slot.reject(new Error('Connection closed'));
          this.pending.delete(id);
        }
        if (!this.closedManually) {
          this.reconnectTimer = setTimeout(() => {
            void this.connect().catch(() => {});
          }, 1500);
        }
      };
    });
  }

  call<T = any>(method: string, params: Record<string, any> = {}): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Host RPC socket not connected'));
    }
    const id = `rpc_${this.nextId++}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  onPush(handler: PushHandler): () => void {
    this.pushHandlers.add(handler);
    return () => this.pushHandlers.delete(handler);
  }

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  private emitStatus(connected: boolean): void {
    for (const h of this.statusHandlers) h(connected);
  }

  close(): void {
    this.closedManually = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.ws = null;
  }
}
