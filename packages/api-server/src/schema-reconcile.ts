/*
 * Compares declared structure with live metadata and generates additive DDL.
 * Changes that require data migration are reported as blockers before any write.
 */
import { createHash } from 'node:crypto';
import type { DatabaseClient } from './database.ts';
import { chatMessageExtensionColumns, type TableDefinition } from './schema.ts';

export interface ColumnState { type: string; required: boolean }
export interface TableState {
  columns: Map<string, ColumnState>;
  primary: string[];
  uniques: string[][];
  indexes?: Map<string, string[]>;
  constraints: Set<string>;
  engine?: string;
}
export type Snapshot = Map<string, TableState>;
export type SchemaAction = { table: string; sql: string };
export interface SchemaPlan { actions: SchemaAction[]; blockers: string[] }

export function quote(client: DatabaseClient, name: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error('Invalid schema identifier');
  const delimiter = client === 'mysql' ? String.fromCharCode(96) : '"';
  return delimiter + name + delimiter;
}

function renderColumn(client: DatabaseClient, name: string, definition: string): string {
  const q = quote(client, name);
  if (client === 'mysql') return q + ' ' + definition;
  let check: string | undefined;
  const type = definition.replace(/^ENUM\(([^)]+)\)/, (_, options: string) => {
    check = 'CHECK (' + q + ' IN (' + options + '))';
    return 'TEXT';
  }).replace(/^(VAR)?BINARY\((\d+)\)/, (_, variable: string | undefined, size: string) => {
    const length = client === 'sqlite' ? 'length' : 'octet_length';
    check = 'CHECK (' + length + '(' + q + ') ' + (variable ? '<=' : '=') + ' ' + size + ')';
    return client === 'sqlite' ? 'BLOB' : 'BYTEA';
  }).replace(/^MEDIUMBLOB/, client === 'sqlite' ? 'BLOB' : 'BYTEA')
    .replace(/^MEDIUMTEXT/, 'TEXT')
    .replace(/^DATETIME\(3\)/, client === 'sqlite' ? 'TEXT' : 'TIMESTAMP(3) WITHOUT TIME ZONE')
    .replace(/^JSON\b/, client === 'sqlite' ? 'TEXT' : 'JSONB')
    .replace(/^(BIGINT|SMALLINT|TINYINT|INT) UNSIGNED/, (_, base: string) => {
      check = 'CHECK (' + q + ' >= 0)';
      return base === 'BIGINT' ? 'BIGINT' : 'INTEGER';
    }).replace(/ CHARACTER SET ascii COLLATE ascii_bin/g, client === 'sqlite' ? ' COLLATE BINARY' : ' COLLATE "C"')
    .replace(/ ON UPDATE CURRENT_TIMESTAMP\(3\)/g, '')
    .replace(/CURRENT_TIMESTAMP\(3\)/g, client === 'sqlite' ? 'CURRENT_TIMESTAMP' : 'CURRENT_TIMESTAMP(3)');
  return q + ' ' + type + (check ? ' ' + check : '');
}

function indexDefinition(value: string) {
  const match = /^(UNIQUE )?KEY (\w+) \(([^)]+)\)$/.exec(value);
  if (!match) return null;
  return { unique: !!match[1], name: match[2]!, columns: match[3]!.split(',').map(col => col.trim()) };
}

export function createTable(client: DatabaseClient, table: TableDefinition): SchemaAction[] {
  const definitions = Object.entries(table.columns).map(([column, def]) => renderColumn(client, column, def));
  const indexes: SchemaAction[] = [];
  for (const constraint of table.constraints) {
    const index = indexDefinition(constraint);
    if (client === 'mysql' || !index) definitions.push(constraint);
    else indexes.push({ table: table.name, sql: 'CREATE ' + (index.unique ? 'UNIQUE ' : '') + 'INDEX IF NOT EXISTS ' + quote(client, index.name) + ' ON ' + quote(client, table.name) + ' (' + index.columns.map(name => quote(client, name)).join(', ') + ')' });
  }
  return [{ table: table.name, sql: 'CREATE TABLE IF NOT EXISTS ' + quote(client, table.name) + ' (\n  ' + definitions.join(',\n  ') + '\n)' + (client === 'mysql' ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : '') }, ...indexes];
}

function equalColumns(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function canonicalType(type: string): string {
  return type.toLowerCase().replace(/\s+/g, '').replace(/^boolean$/, 'tinyint(1)').replace(/^integer$/, 'int').replace(/^charactervarying/, 'varchar').replace(/^timestamp\((\d+)\)withouttimezone$/, 'timestamp($1)');
}

export function planSchema(client: DatabaseClient, tables: readonly TableDefinition[], snapshot: Snapshot): SchemaPlan {
  const actions: SchemaAction[] = [];
  const blockers: string[] = [];
  for (const table of tables) {
    const actual = snapshot.get(table.name);
    if (!actual) { actions.push(...createTable(client, table)); continue; }
    if (client === 'mysql' && actual.engine !== 'InnoDB') blockers.push(table.name + ': expected InnoDB');
    const indexActions: SchemaAction[] = [];
    for (const constraint of table.constraints) {
      const primary = /^PRIMARY KEY \(([^)]+)\)$/.exec(constraint)?.[1];
      if (primary && !equalColumns(primary.split(', '), actual.primary)) blockers.push(table.name + ': primary key mismatch');
      const index = indexDefinition(constraint);
      if (index?.unique && !actual.uniques.some(columns => equalColumns(index.columns, columns))) blockers.push(table.name + ': missing unique key ' + index.name + '; inspect duplicates before adding it');
      if (index && !index.unique && actual.indexes) {
        const columns = actual.indexes.get(index.name);
        if (!columns) {
          const target = quote(client, table.name);
          const indexName = quote(client, index.name);
          const keys = index.columns.map(name => quote(client, name)).join(', ');
          indexActions.push({ table: table.name, sql: 'CREATE INDEX ' + indexName + ' ON ' + target + ' (' + keys + ')' });
        } else if (!equalColumns(index.columns, columns)) {
          blockers.push(table.name + ': incompatible index ' + index.name);
        }
      }
      const named = /^CONSTRAINT (\w+)/.exec(constraint)?.[1];
      if (named && client !== 'sqlite' && !actual.constraints.has(named)) blockers.push(table.name + ': missing constraint ' + named);
    }
    for (const [name, definition] of Object.entries(table.columns)) {
      const seen = actual.columns.get(name);
      const required = /\bNOT NULL\b/.test(definition);
      if (seen) {
        const rendered = renderColumn(client, name, definition).slice(quote(client, name).length + 1);
        const expectedType = rendered.split(/ (?:CHARACTER SET|COLLATE|NOT NULL|NULL|DEFAULT|CHECK)\b/, 1)[0]!;
        if (canonicalType(seen.type) !== canonicalType(expectedType) || seen.required !== required) blockers.push(table.name + '.' + name + ': type or nullability mismatch');
        continue;
      }
      if (required && !/\bDEFAULT\b/.test(definition) || client === 'sqlite' && /CURRENT_TIMESTAMP/.test(definition)) {
        blockers.push(table.name + '.' + name + ': explicit backfill required');
        continue;
      }
      actions.push({ table: table.name, sql: 'ALTER TABLE ' + quote(client, table.name) + ' ADD COLUMN ' + renderColumn(client, name, definition) });
    }
    actions.push(...indexActions);
  }
  return { actions, blockers };
}

/**
 * Extension columns whose absence only costs the feature they carry: text, media and
 * recall keep running, and the affected rows degrade to their own timeline slot.
 */
export const deferredMessageColumns = ['anchor_seq'] as const;

export function isDeferredMessageColumn(action: SchemaAction): boolean {
  return action.table === 'messages' && deferredMessageColumns.some(column =>
    action.sql.startsWith('ALTER TABLE ' + quote('mysql', 'messages') + ' ADD COLUMN ' + quote('mysql', column) + ' '));
}

export function isPendingChatMessageExtension(action: SchemaAction): boolean {
  if (action.table === 'media_objects') return action.sql.startsWith('CREATE TABLE IF NOT EXISTS ');
  if (action.table !== 'messages') return false;
  const columns = Object.keys(chatMessageExtensionColumns);
  return columns.some(column => action.sql.startsWith('ALTER TABLE ' + quote('mysql', 'messages') + ' ADD COLUMN ' + quote('mysql', column) + ' '));
}

export function planDigest(plans: unknown): string {
  return createHash('sha256').update(JSON.stringify(plans)).digest('hex');
}
