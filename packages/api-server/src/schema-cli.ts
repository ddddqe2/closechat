/*
 * Plans and applies additive schema changes for business, key and audit databases.
 * No command creates a database; sync requires the digest of a fresh reviewed plan.
 */
import { existsSync } from 'node:fs';
import type { PoolConnection } from 'mysql2/promise';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite';
import { databaseSchema } from './schema.ts';
import { mysqlPool, resolveDatabaseTargets } from './database.ts';
import type { DatabaseClient, DatabaseTarget } from './database.ts';
import { planDigest, planSchema, type SchemaAction, type Snapshot } from './schema-reconcile.ts';

interface Driver {
  client: DatabaseClient;
  snapshot(): Promise<Snapshot>;
  execute(sql: string): Promise<void>;
  close(): Promise<void>;
  commit(): Promise<void>;
}

type Row = Record<string, string | number | null>;

async function makeDriver(target: DatabaseTarget, writing: boolean): Promise<Driver> {
  if (target.client === 'sqlite') {
    if (!existsSync(target.file)) throw new Error('SQLite 数据库文件不存在 · role=' + target.role);
    // Loaded on demand: importing node:sqlite at module scope prints an experimental warning
    // in every MySQL deployment that only needed the schema reader.
    const { DatabaseSync } = await import('node:sqlite');
    const db: SqliteDatabase = new DatabaseSync(target.file, { readOnly: !writing, enableForeignKeyConstraints: true });
    if (writing) db.exec('BEGIN IMMEDIATE');
    return {
      client: 'sqlite',
      async snapshot() {
        const result: Snapshot = new Map();
        for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
          if (!/^[a-z][a-z0-9_]*$/.test(name)) continue;
          const columns = db.prepare('SELECT * FROM pragma_table_info(?)').all(name) as Array<{ name: string; type: string; pk: number; notnull: number }>;
          const indexes = db.prepare('SELECT name, "unique" AS is_unique, origin, partial FROM pragma_index_list(?)').all(name) as { name: string; is_unique: number; origin: string; partial: number }[];
          const entries = indexes.map(index => ({ ...index, columns: index.partial ? [] : (db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index.name) as Array<{ name: string | null }>).map(col => col.name ?? '') }));
          result.set(name, {
            columns: new Map(columns.map(col => [col.name, { type: col.type, required: !!col.notnull }])),
            primary: columns.filter(col => col.pk > 0).sort((a,b) => a.pk - b.pk).map(col => col.name),
            uniques: entries.filter(index => index.is_unique && index.origin !== 'pk').map(index => index.columns),
            indexes: new Map(entries.map(index => [index.name, index.columns])),
            constraints: new Set(),
          });
        }
        return result;
      },
      async execute(sql) { db.exec(sql); }, async commit() { if (writing) db.exec('COMMIT'); }, async close() { db.close(); },
    };
  }
  if (target.client === 'mysql') {
    const pool = mysqlPool(target, 1);
    try {
      const connection = await pool.getConnection();
      if (writing) {
        const [rows] = await connection.query('SELECT GET_LOCK(?, 5) AS acquired', ['closechat:schema:' + target.role + ':' + target.name]);
        if ((rows as Array<{ acquired: number }>)[0]?.acquired !== 1) throw new Error('不能取得数据库结构锁');
      }
      return {
        client: 'mysql',
        snapshot: () => readMySqlSchema(connection, target.name),
        async execute(sql) { await connection.query(sql); }, async commit() {},
        async close() { connection.destroy(); await pool.end(); },
      };
    } catch (error) { await pool.end(); throw error; }
  }
  const { Client } = await import('pg');
  const pg = new Client({ host: target.host, port: target.port, database: target.name, user: target.user, password: target.password, connectionTimeoutMillis: 3000, ssl: target.ca ? { ca: await readFile(target.ca, 'utf8'), rejectUnauthorized: true } : false });
  await pg.connect();
  try {
    await pg.query('SET search_path TO public');
    if (writing) {
      await pg.query('BEGIN');
      await pg.query("SELECT pg_advisory_xact_lock(hashtext('closechat:schema'))");
    }
  } catch (error) { await pg.end(); throw error; }
  const query = async (sql: string) => (await pg.query<Row>(sql)).rows;
  return {
    client: 'postgresql',
    async snapshot() {
      return collect(
        await query("SELECT t.relname AS table_name,a.attname AS column_name,format_type(a.atttypid,a.atttypmod) AS column_type,CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS nullable FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_attribute a ON a.attrelid=t.oid WHERE n.nspname='public' AND t.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped"),
        await query("SELECT t.relname AS table_name,CASE WHEN i.indisprimary THEN 'PRIMARY' ELSE x.relname END AS index_name,a.attname AS column_name,k.position,CASE WHEN i.indisunique THEN 0 ELSE 1 END AS non_unique,CASE WHEN i.indpred IS NOT NULL OR i.indexprs IS NOT NULL OR NOT i.indisvalid THEN 1 ELSE NULL END AS prefix_length FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace JOIN pg_class x ON x.oid=i.indexrelid CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,position) LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum WHERE n.nspname='public' AND k.position<=i.indnkeyatts ORDER BY k.position"),
        await query("SELECT t.relname AS table_name,c.conname AS constraint_name FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public'"),
      );
    },
    async execute(sql) { await pg.query(sql); },
    async commit() { if (writing) await pg.query('COMMIT'); },
    async close() { await pg.end(); },
  };
}

export async function readMySqlSchema(connection: Pick<PoolConnection, 'query'>, database: string): Promise<Snapshot> {
  const query = async (sql: string) => (await connection.query(sql, [database]))[0] as Row[];
  return collect(
    await query("SELECT t.TABLE_NAME AS table_name,t.ENGINE AS engine,c.COLUMN_NAME AS column_name,c.COLUMN_TYPE AS column_type,c.IS_NULLABLE AS nullable FROM information_schema.TABLES t JOIN information_schema.COLUMNS c USING (TABLE_SCHEMA,TABLE_NAME) WHERE t.TABLE_SCHEMA=? AND t.TABLE_TYPE='BASE TABLE'"),
    await query('SELECT TABLE_NAME AS table_name,INDEX_NAME AS index_name,COLUMN_NAME AS column_name,SEQ_IN_INDEX AS position,SUB_PART AS prefix_length,NON_UNIQUE AS non_unique FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? ORDER BY SEQ_IN_INDEX'),
    await query('SELECT TABLE_NAME AS table_name,CONSTRAINT_NAME AS constraint_name FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=?'),
  );
}

function collect(columns: Row[], indexes: Row[], constraints: Row[]): Snapshot {
  const result: Snapshot = new Map();
  for (const row of columns) {
    const name = String(row.table_name);
    const table = result.get(name) ?? { columns: new Map(), primary: [], uniques: [], indexes: new Map(), constraints: new Set(), ...(row.engine ? { engine: String(row.engine) } : {}) };
    table.columns.set(String(row.column_name), { type: String(row.column_type), required: row.nullable === 'NO' });
    result.set(name, table);
  }
  const groups = new Map<string, { table: string; name: string; cols: string[]; unique: boolean }>();
  for (const row of indexes) {
    const table = String(row.table_name);
    const name = String(row.index_name);
    const key = table + ':' + name;
    const entry = groups.get(key) ?? { table, name, cols: [], unique: Number(row.non_unique) === 0 };
    entry.cols.push(row.prefix_length != null || row.column_name == null ? '' : String(row.column_name));
    groups.set(key, entry);
  }
  for (const { table, name, cols, unique } of groups.values()) {
    const state = result.get(table);
    if (!state) continue;
    if (name === 'PRIMARY') state.primary = cols;
    else {
      state.indexes?.set(name, cols);
      if (unique) state.uniques.push(cols);
    }
  }
  for (const row of constraints) result.get(String(row.table_name))?.constraints.add(String(row.constraint_name));
  return result;
}

export async function runSchemaCommand(args: string[], cwd: string, env: NodeJS.ProcessEnv, output = console.log): Promise<void> {
  const command = args[0];
  if (!['check', 'plan', 'sync'].includes(command ?? '')) throw new Error('用法: pnpm db:check | db:plan | db:sync --digest=<plan sha256>');
  const targets = resolveDatabaseTargets(env, true);
  const plans: Array<{ role: string; client: string; name: string; actions: SchemaAction[]; blockers: string[] }> = [];
  const drivers: Driver[] = [];
  try {
    for (const target of targets) {
      const driver = await makeDriver(target, command === 'sync');
      drivers.push(driver);
      const snapshot = await driver.snapshot();
      const plan = planSchema(target.client, databaseSchema[target.role], snapshot);
      plans.push({ role: target.role, client: target.client, name: 'name' in target ? JSON.stringify([target.host, target.port, target.name]) : target.file, actions: plan.actions, blockers: plan.blockers });
    }
    const digest = planDigest(plans);
    if (command === 'check') {
      for (const plan of plans) output('[db:check] role=' + plan.role + ' client=' + plan.client + ' target=' + plan.name + ' add=' + plan.actions.length + ' blockers=' + plan.blockers.length);
      if (plans.some(plan => plan.blockers.length)) throw new Error('结构存在不安全差异，已停止；请审查 blocker。');
      return;
    }
    if (command === 'plan') {
      const file = resolve(cwd, '.local/db-plan.json');
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ createdAt: new Date().toISOString(), digest, plans }, null, 2), { mode: 0o600 });
      output('[db:plan] sha256=' + digest + ' path=' + file);
      for (const plan of plans) {
        for (const action of plan.actions) output('[' + plan.role + '] ' + action.table + ' ' + action.sql);
        for (const blocker of plan.blockers) console.error('[blocker] ' + plan.role + ' ' + blocker);
      }
      return;
    }
    const expected = args.find(argument => argument.startsWith('--digest='))?.slice('--digest='.length);
    if (!expected || expected !== digest) throw new Error('db:sync 需要本次审阅的 --digest=' + digest);
    if (plans.some(plan => plan.blockers.length)) throw new Error('检测到不安全结构差异；未应用任何语句。');
    const approved = JSON.parse(await readFile(resolve(cwd, '.local/db-plan.json'), 'utf8')) as { digest?: string; plans?: unknown };
    if (approved.digest !== digest || planDigest(approved.plans ?? null) !== digest) throw new Error('已审阅计划缺失或发生变化');

    let applied = 0;
    for (const [index, plan] of plans.entries()) {
      for (const action of plan.actions as Array<{ sql: string }>) {
        await drivers[index]!.execute(action.sql);
        applied++;
      }
    }
    for (const [index, target] of targets.entries()) {
      const remaining = planSchema(target.client, databaseSchema[target.role], await drivers[index]!.snapshot());
      if (remaining.actions.length || remaining.blockers.length) {
        throw new Error('结构应用后复查失败 · role=' + target.role + ' · ' + remaining.blockers.join(', '));
      }
    }
    for (const driver of drivers) await driver.commit();
    output('[db:sync] applied=' + applied + ' sha256=' + digest + ' destructive=0');
  } finally {
    await Promise.allSettled(drivers.map(driver => driver.close()));
  }
}

async function main(): Promise<void> {
  const envPath = resolve('.env');
  const { parseEnv } = await import('node:util');
  const env = { ...(existsSync(envPath) ? parseEnv(await readFile(envPath, 'utf8')) : {}), ...process.env };
  await runSchemaCommand(process.argv.slice(2), process.cwd(), env);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) void main().catch(error => {
  console.error('[db] failed: ' + (error instanceof Error ? error.message : 'unknown error'));
  process.exitCode = 1;
});
