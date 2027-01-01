import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { createRealDb } from './helpers/realsql-db';
import { initializeDatabase, normalizeProjectionHappenedAt, SCHEMA_VERSION } from '../src/db/schema';

// v13 数据归一化（read_tx_projection.happened_at → 固定 3 位毫秒 UTC Z）失败时不能悄悄丢掉：
// 版本号照常推进但留 pending 标记，后续冷启动在快路径里重试，成功后清标记。
let sqlite: DatabaseSync;
let db: D1Database;

beforeEach(async () => {
  const real = createRealDb();
  db = real.db;
  sqlite = real.sqlite;
});
afterEach(() => sqlite.close());

const meta = (key: string) => (sqlite.prepare('SELECT value FROM app_metadata WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;

function seedLegacyRows(n: number) {
  sqlite.prepare("INSERT INTO users (id, email, password_hash, is_admin) VALUES ('u', 'v13@x.com', 'x', 0)").run();
  sqlite.prepare("INSERT INTO ledgers (id, user_id, external_id, name, currency, month_start_day, created_at) VALUES ('lg', 'u', 'lg', '账本', 'CNY', 1, datetime('now'))").run();
  const ins = sqlite.prepare("INSERT INTO read_tx_projection (ledger_id, sync_id, user_id, tx_type, amount, happened_at) VALUES (?, ?, 'u', 'expense', 1, ?)");
  ins.run('lg', 'l1', '2026-12-30 13:56:00.819058');   // Python SQLAlchemy
  ins.run('lg', 'l2', '2026-12-30T13:56:00+00:00');    // 旧 Web
  ins.run('lg', 'l3', '2026-12-30T13:56:00');          // 无小数
  ins.run('lg', 'l4', '2026-12-30T13:56:00.123Z');     // 已规范
  ins.run('lg', 'l5', '2026-12-30T13:56:00.123456+00:00');
  ins.run('lg', 'l6', '2026-12-30 13:56:00.5');
  ins.run('lg', 'l7', 'not-a-date');                   // 不可解析：原样保留
  for (let i = 7; i < n; i++) ins.run('lg', `x${i}`, `2026-12-30 13:56:00.${String(i).padStart(3, '0')}`);
}

describe('v13 happened_at 归一化：分块 + 失败可重试', () => {
  it('按块归一化所有遗留格式，已规范/不可解析的行不动', async () => {
    await initializeDatabase(db);
    seedLegacyRows(23);
    const changed = await normalizeProjectionHappenedAt(db, 5);
    expect(changed).toBe(21); // 23 行 − 1 行已规范 − 1 行不可解析
    const vals = sqlite.prepare('SELECT happened_at FROM read_tx_projection ORDER BY rowid').all() as { happened_at: string }[];
    expect(vals.map(v => v.happened_at)).toEqual([
      '2026-12-30T13:56:00.819Z', '2026-12-30T13:56:00.000Z', '2026-12-30T13:56:00.000Z', '2026-12-30T13:56:00.123Z',
      '2026-12-30T13:56:00.123Z', '2026-12-30T13:56:00.500Z', 'not-a-date',
      ...Array.from({ length: 16 }, (_, i) => `2026-12-30T13:56:00.${String(i + 7).padStart(3, '0')}Z`),
    ]);
    // 幂等
    expect(await normalizeProjectionHappenedAt(db, 5)).toBe(0);
  });

  it('迁移时归一化失败 → 留 pending 标记、版本照常推进；下次冷启动快路径重试成功并清标记', async () => {
    let failNext = true;
    const orig = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      const stmt = orig(sql);
      if (failNext && /UPDATE read_tx_projection\s+SET happened_at = strftime/.test(sql)) {
        failNext = false;
        return { ...stmt, run: async () => { throw new Error('D1_ERROR: simulated transient failure'); } };
      }
      return stmt;
    };
    await initializeDatabase(db);
    expect(meta('schema_version')).toBe(String(SCHEMA_VERSION));
    expect(meta('happened_at_normalize_pending')).toBe('1');

    seedLegacyRows(3);
    // 下一次冷启动：版本已匹配 → 快路径，但 pending 标记触发重试
    await initializeDatabase(db);
    expect(meta('happened_at_normalize_pending')).toBeNull();
    expect((sqlite.prepare("SELECT happened_at FROM read_tx_projection WHERE sync_id = 'l1'").get() as { happened_at: string }).happened_at).toBe('2026-12-30T13:56:00.819Z');
  });
});
