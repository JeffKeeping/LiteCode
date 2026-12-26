import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

export type SkillScope = 'global' | 'project' | 'agent';

export interface SkillDefinition {
  id: string;
  name: string;
  description: string;
  scope: SkillScope;
  instructions: string;
  sourcePath?: string;
  enabled: boolean;
}

/**
 * Scoped SkillRegistry loading on-demand SKILL.md instruction packs
 * across global, project, and agent scopes.
 */
export class SkillRegistry {
  private readonly skills = new Map<string, SkillDefinition>();

  register(skill: SkillDefinition): () => void {
    this.skills.set(skill.id, structuredClone(skill));
    return () => {
      this.skills.delete(skill.id);
    };
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const s = this.skills.get(id);
    if (!s) return false;
    s.enabled = enabled;
    return true;
  }

  list(scope?: SkillScope): SkillDefinition[] {
    return Array.from(this.skills.values())
      .filter((s) => (!scope || s.scope === scope))
      .map((s) => structuredClone(s))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  loadDirectory(dirPath: string, scope: SkillScope): number {
    if (!fs.existsSync(dirPath)) return 0;
    let count = 0;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const skillFile = entry.isDirectory()
        ? path.join(dirPath, entry.name, 'SKILL.md')
        : entry.name.endsWith('.md')
          ? path.join(dirPath, entry.name)
          : null;
      if (!skillFile || !fs.existsSync(skillFile)) continue;
      const parsed = parseSkillMarkdown(skillFile, scope);
      if (parsed) {
        this.skills.set(parsed.id, parsed);
        count++;
      }
    }
    return count;
  }

  matchRelevant(query: string, allowedScopes: SkillScope[] = ['global', 'project', 'agent']): SkillDefinition[] {
    const lower = query.toLowerCase();
    return Array.from(this.skills.values())
      .filter((s) => s.enabled && allowedScopes.includes(s.scope))
      .filter((s) => {
        const hay = `${s.name} ${s.description}`.toLowerCase();
        return lower.split(/\s+/).some((tok) => tok.length >= 2 && hay.includes(tok));
      })
      .slice(0, 3)
      .map((s) => structuredClone(s));
  }
}

function parseSkillMarkdown(filePath: string, scope: SkillScope): SkillDefinition | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    const meta = match ? ((parseYaml(match[1]!) as Record<string, unknown> | null) ?? {}) : {};
    const body = match ? (match[2] ?? '').trim() : raw.trim();
    const fallbackName = path.basename(path.dirname(filePath));
    const name = String(meta.name ?? fallbackName);
    const id = `${scope}:${name.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`;
    return {
      id,
      name,
      description: String(meta.description ?? body.slice(0, 140)),
      scope,
      instructions: body,
      sourcePath: filePath,
      enabled: true,
    };
  } catch {
    return null;
  }
}
