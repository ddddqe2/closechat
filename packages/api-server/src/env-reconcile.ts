/*
 * Adds configuration keys that a newer version expects but the local .env has never seen,
 * by appending the matching section of .env.example. Existing lines are never rewritten,
 * reordered or duplicated, so a working local configuration survives an upgrade untouched.
 * Values written here are read by the next start, not by the process that wrote them.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const keyLine = /^\s*(?:#\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const sectionHeader = /^#\s*-{2,}.*-{2,}\s*$/;
const activeKey = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/;

interface KeyEntry {
  name: string;
  /** Comment lines directly above the key in the template; they travel with it. */
  lead: string[];
  line: string;
}

interface Section {
  /** Header line plus the note block under it, so an appended key never arrives without context. */
  intro: string[];
  keys: KeyEntry[];
}

function presentKeys(content: string): Set<string> {
  const names = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const match = keyLine.exec(line);
    if (match) names.add(match[1]!);
  }
  return names;
}

function splitSections(template: string): Section[] {
  const lines = template.split(/\r?\n/);
  const sections: Section[] = [];
  let current: Section = { intro: [], keys: [] };
  let pending: string[] = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trimStart().startsWith('#')) {
      if (sectionHeader.test(line)) {
        if (current.intro.length || current.keys.length) sections.push(current);
        current = { intro: [line], keys: [] };
        let next = index + 1;
        for (; next < lines.length; next++) {
          const candidate = lines[next]!;
          if (!candidate.trimStart().startsWith('#') || sectionHeader.test(candidate)) break;
          current.intro.push(candidate);
        }
        index = next - 1;
        pending = [];
      } else {
        pending.push(line);
      }
      continue;
    }
    if (line.trim() === '') { pending = []; continue; }
    const match = activeKey.exec(line);
    if (match) {
      current.keys.push({ name: match[1]!, lead: pending, line });
      pending = [];
    } else {
      pending = [];
    }
  }
  if (current.intro.length || current.keys.length) sections.push(current);
  return sections;
}

export interface EnvReconcileResult {
  envPath: string | null;
  added: string[];
}

export function reconcileEnvFile(workspaceRoot: string, dryRun = false): EnvReconcileResult {
  if (process.env.CLOSECHAT_ENV_RECONCILE === '0') return { envPath: null, added: [] };
  const templatePath = resolve(workspaceRoot, '.env.example');
  const envPath = resolve(workspaceRoot, '.env');
  if (!existsSync(templatePath) || !existsSync(envPath)) return { envPath: null, added: [] };

  const template = readFileSync(templatePath, 'utf8');
  const existing = readFileSync(envPath, 'utf8');
  const normalized = existing.replace(/\r\n/g, '\n');
  const known = presentKeys(existing);

  const blocks: string[] = [];
  const added: string[] = [];
  for (const section of splitSections(template)) {
    const missing = section.keys.filter(entry => !known.has(entry.name));
    if (!missing.length) continue;
    const block: string[] = [];
    const intro = section.intro.join('\n');
    if (intro && !normalized.includes(intro)) block.push(...section.intro);
    for (const entry of missing) {
      block.push(...entry.lead, entry.line);
      added.push(entry.name);
    }
    blocks.push(block.join('\n'));
  }
  if (!added.length) return { envPath, added: [] };

  const header = '\n# ===== 以下由启动流程按 .env.example 补齐，既有配置未被改动，请按需填写 =====\n';
  if (!dryRun) appendFileSync(envPath, header + blocks.join('\n\n') + '\n', 'utf8');
  return { envPath, added };
}
