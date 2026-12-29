// tests/setup.ts
// 用 Vite `?raw` import 读取 SQL（避免在 Workers 运行时用 node:fs）
// 注意：tests/setup.ts 同时被 vitest.config.ts 的 setupFiles 引用，
// 也被 integration.test.ts 显式 import。
import schemaSql from '../src/db/migrations/001_init.sql?raw';
import extensionUsersSql from '../src/db/migrations/002_extension_users.sql?raw';
import partialClaimParentTaskSql from '../src/db/migrations/005_partial_claim_parent_task.sql?raw';
import listingsSql from '../src/db/migrations/006_listings.sql?raw';
import tasksListingIdSql from '../src/db/migrations/007_tasks_listing_id.sql?raw';
import dropParentTaskIdSql from '../src/db/migrations/008_drop_parent_task_id.sql?raw';
import chainSyncSql from '../src/db/migrations/009_chain_sync.sql?raw';
import chainSyncPerShipSql from '../src/db/migrations/010_chain_sync_per_ship.sql?raw';
import userConfigsSql from '../src/db/migrations/012_user_configs.sql?raw';
import type { Env } from '../src/config';

export const SCHEMA_SQL = schemaSql;

// D1 的 prepare() 只能执行单条语句；db.exec() 可一次执行整个 schema
// （exec 会按 SQLite 规则正确处理 trigger 内部的 ; ）
// 注意：Miniflare 的 D1 exec 在某些版本会按行切分输入，多行 CREATE TABLE
// 会被截断为 "incomplete input"。把换行折叠为空格、压成单行后，exec 能
// 按 SQLite 规则切分语句（trigger 的 BEGIN/END 也能正确处理）。
export function formatSqlForExec(sql: string): string {
  // 移除单行注释（-- ... 至行尾），折叠为单行，避免 exec 按行误切。
  // 兼容 Windows CRLF（\r\n），避免残留 \r 导致 --.*$ 失效。
  return sql
    .split(/\r?\n/)
    .map(line => line.replace(/--.*$/, '').trim())
    .filter(line => line.length > 0)
    .join(' ');
}

// 应用 schema 到测试 D1
export async function applySchema(env: Env): Promise<void> {
  await env.DB.exec(formatSqlForExec(schemaSql));
  await env.DB.exec(formatSqlForExec(extensionUsersSql));
  await env.DB.exec(formatSqlForExec(partialClaimParentTaskSql));
  await env.DB.exec(formatSqlForExec(listingsSql));
  await env.DB.exec(formatSqlForExec(tasksListingIdSql));
  await env.DB.exec(formatSqlForExec(dropParentTaskIdSql));
  await env.DB.exec(formatSqlForExec(chainSyncSql));
  await env.DB.exec(formatSqlForExec(chainSyncPerShipSql));
  await env.DB.exec(formatSqlForExec(userConfigsSql));
}

// 清空所有表（每个测试前调用）
// v0.13+ 存储隔离按测试文件，所有测试共享同一个 D1。
// 删除顺序必须按外键依赖（子表→父表），避免 FOREIGN KEY constraint failed。
export async function truncateAll(env: Env): Promise<void> {
  const tables = [
    'task_notes',      // 引用 tasks, users
    'tasks',           // 引用 users（listings 暂不引用 tasks，可不删）
    'refresh_tokens',  // 引用 users
    'invite_codes',    // users.invite_code_id 指向此表（无显式 FK，但逻辑相关）
    'audit_logs',      // 无外键
    'rate_limit_buckets', // 无外键
    'listings',        // 引用 users；最后删
    'chain_sync',      // 无外键；按 company_code 隔离
    'extension_users', // 无外键
    'user_config_chunks', // 引用 users
    'user_configs',    // 引用 users
    'users',           // 最后删除（被其他表引用）
  ];
  for (const t of tables) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
}

// 直接插入一个 BOARD 用户（绕过注册流程，用于测试 boardOnly 路由）
// 注意：users.invite_code_id 为 NOT NULL UNIQUE（架构 §12.5），
// 所以必须先插一行 invite_codes 再引用其 id（即使该码不会被使用）
export async function seedBoardUser(env: Env, email = 'board@test.local'): Promise<{ id: string; email: string }> {
  // 幂等：同一测试内多次调用（如 listings 的 registerCollaborator 每次都 seed）
  // 直接返回已有用户，避免 UNIQUE 约束冲突。
  const existing = await env.DB.prepare(`SELECT id FROM users WHERE email = ?`)
    .bind(email).first<{ id: string }>();
  if (existing) return { id: existing.id, email };
  const { hashPassword } = await import('../src/utils/password');
  const { generateInviteCode } = await import('../src/utils/invite-code');
  const passwordHash = await hashPassword('password123');
  const userId = crypto.randomUUID();
  const inviteId = crypto.randomUUID();
  // 生成一个不重复的码（10 位 base32），用于满足 users.invite_code_id 的外键/唯一约束
  const code = generateInviteCode();
  await env.DB.prepare(
    `INSERT INTO invite_codes (id, code, created_by) VALUES (?, ?, ?)`,
  ).bind(inviteId, code, userId).run();
  await env.DB.prepare(
    `INSERT INTO users (id, email, password_hash, prun_username, company_code, display_name, role, invite_code_id)
     VALUES (?, ?, ?, ?, ?, ?, 'BOARD', ?)`,
  // prun_username 带随机后缀，避免与测试中通过注册流程创建的
  // board_user/BRC 等用户撞 (prun_username, company_code) 唯一约束。
  ).bind(userId, email, passwordHash, `board_${userId.slice(0, 8)}`, 'BRC', 'Board User', inviteId).run();
  return { id: userId, email };
}
