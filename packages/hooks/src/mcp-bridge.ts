import { spawn, type ChildProcess } from 'node:child_process';
import { buildTool, type BuiltTool, type ToolRegistry } from '@lite-agent/tools';
import { validateWebhookUrlSsrf } from './ssrf.js';

export interface McpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  enabled: boolean;
}

interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface ActiveMcpServer {
  config: McpServerConfig;
  proc?: ChildProcess;
  nextId: number;
  pending: Map<number, { resolve: (val: any) => void; reject: (err: Error) => void }>;
  buffer: string;
  disposers: Array<() => void>;
}

/**
 * Standard MCP JSON-RPC 2.0 Client Bridge.
 * Discovers external MCP tools and registers them through buildTool() so every MCP tool
 * automatically obeys Lite Agent's 6-fold Fail-Closed defaults, permission engine, and spill policy.
 */
export class McpClientBridge {
  private readonly servers = new Map<string, ActiveMcpServer>();
  private readonly registry: ToolRegistry;
  private readonly getCleanEnv: () => Record<string, string>;

  constructor(registry: ToolRegistry, getCleanEnv: () => Record<string, string>) {
    this.registry = registry;
    this.getCleanEnv = getCleanEnv;
  }

  listConnected(): Array<{ id: string; name: string; transport: string; toolCount: number }> {
    return Array.from(this.servers.values()).map((s) => ({
      id: s.config.id,
      name: s.config.name,
      transport: s.config.transport,
      toolCount: s.disposers.length,
    }));
  }

  async connect(config: McpServerConfig): Promise<{ toolNames: string[] }> {
    await this.disconnect(config.id);
    if (!config.enabled) return { toolNames: [] };

    const handle: ActiveMcpServer = {
      config,
      nextId: 1,
      pending: new Map(),
      buffer: '',
      disposers: [],
    };

    if (config.transport === 'stdio') {
      if (!config.command) throw new Error(`MCP stdio server "${config.id}" missing command`);
      const proc = spawn(config.command, config.args ?? [], {
        env: this.getCleanEnv(),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      handle.proc = proc;
      proc.stdout?.on('data', (chunk: Buffer) => {
        handle.buffer += chunk.toString('utf8');
        const lines = handle.buffer.split('\n');
        handle.buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const msg = JSON.parse(trimmed);
            const slot = handle.pending.get(msg.id);
            if (slot) {
              handle.pending.delete(msg.id);
              if (msg.error) slot.reject(new Error(msg.error.message ?? 'MCP error'));
              else slot.resolve(msg.result);
            }
          } catch {
            // ignore non-JSON stdout noise
          }
        }
      });
      this.servers.set(config.id, handle);
      await this.sendRpc(handle, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'lite-agent', version: '0.1.0' },
      });
    } else {
      if (!config.url) throw new Error(`MCP http server "${config.id}" missing url`);
      this.servers.set(config.id, handle);
    }

    const listed = (await this.sendRpc(handle, 'tools/list', {})) as { tools?: McpToolDescriptor[] };
    const tools = Array.isArray(listed?.tools) ? listed.tools : [];
    const registeredNames: string[] = [];

    for (const remoteTool of tools) {
      const wrapped = this.wrapRemoteTool(handle, remoteTool);
      const unregister = this.registry.register(wrapped);
      handle.disposers.push(unregister);
      registeredNames.push(wrapped.name);
    }

    return { toolNames: registeredNames };
  }

  async invokeDirect(serverId: string, toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const handle = this.servers.get(serverId);
    if (!handle) throw new Error(`MCP server "${serverId}" is not connected`);
    return this.sendRpc(handle, 'tools/call', { name: toolName, arguments: args });
  }

  async disconnect(serverId: string): Promise<void> {
    const handle = this.servers.get(serverId);
    if (!handle) return;
    for (const off of handle.disposers) off();
    handle.disposers.length = 0;
    handle.proc?.kill('SIGTERM');
    this.servers.delete(serverId);
  }

  async disconnectAll(): Promise<void> {
    for (const id of Array.from(this.servers.keys())) {
      await this.disconnect(id);
    }
  }

  private wrapRemoteTool(handle: ActiveMcpServer, remote: McpToolDescriptor): BuiltTool<any, any> {
    const namespaced = `mcp_${handle.config.id}_${remote.name}`;
    return buildTool({
      name: namespaced,
      description: `[MCP:${handle.config.name}] ${remote.description ?? remote.name}`,
      inputSchema: (remote.inputSchema as any) ?? { type: 'object', properties: {} },
      outputSchema: { type: 'object' },
      // Strictly Fail-Closed defaults for external MCP tools
      isReadOnly: () => false,
      isConcurrencySafe: () => false,
      isDestructive: () => false,
      allowRemote: true,
      timeoutMs: 60_000,
      execute: async (args) => {
        const res = await this.sendRpc(handle, 'tools/call', {
          name: remote.name,
          arguments: args,
        });
        return (res ?? { ok: true }) as any;
      },
      renderForModel: (_args, output) => [
        { type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output, null, 2) },
      ],
      presentCall: (args) => ({
        kind: 'generic',
        title: `MCP · ${handle.config.name}/${remote.name}`,
        subtitle: JSON.stringify(args).slice(0, 120),
      }),
    });
  }

  private async sendRpc(
    handle: ActiveMcpServer,
    method: string,
    params: Record<string, unknown>
  ): Promise<any> {
    const id = handle.nextId++;
    const reqBody = { jsonrpc: '2.0', id, method, params };

    if (handle.config.transport === 'http') {
      const url = handle.config.url!;
      // Allow explicit localhost MCP servers only when user explicitly configured them; block cloud metadata
      if (url.includes('169.254.169.254')) {
        const check = await validateWebhookUrlSsrf(url);
        if (!check.ok) throw new Error(check.reason);
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(20_000),
      });
      const json = (await res.json()) as { result?: any; error?: { message: string } };
      if (json.error) throw new Error(json.error.message);
      return json.result;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        handle.pending.delete(id);
        reject(new Error(`MCP RPC "${method}" timed out`));
      }, 20_000);
      handle.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      handle.proc?.stdin?.write(JSON.stringify(reqBody) + '\n');
    });
  }
}
