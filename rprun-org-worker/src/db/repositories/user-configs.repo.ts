// src/db/repositories/user-configs.repo.ts
// 插件配置云端同步仓储：按 user_id 单槽存储 gzip 压缩后的全量脱敏配置。
// 为规避 D1 单行 1 MB 限制及 BLOB 参数 JSON-RPC 数组序列化膨胀，
// 每片取 384 KB 原始字节（3 的倍数，base64 编码后严格 <= 512 KB TEXT），
// 写入与读取均走 db.batch 保持元信息与分片一致。
import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';

// 384 KiB = 393,216 bytes（3 的倍数），base64 后严格 512 KiB。
export const USER_CONFIG_CHUNK_BYTES = 384 * 1024;

const BASE64_SLICE_SIZE = 0x4000;

export interface UserConfigMetaRow {
  user_id: string;
  extension_version: string;
  raw_size_bytes: number;
  compressed_bytes: number;
  chunk_count: number;
  sha256: string;
  updated_at: string;
}

interface UserConfigChunkRow {
  chunk_index: number;
  data: string;
}

export interface UserConfigSnapshot {
  meta: UserConfigMetaRow;
  bytes: Uint8Array;
}

export interface PutUserConfigParams {
  userId: string;
  extensionVersion: string;
  rawSizeBytes: number;
  bytes: Uint8Array;
  sha256: string;
  updatedAt: string;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += BASE64_SLICE_SIZE) {
    const sub = bytes.subarray(i, i + BASE64_SLICE_SIZE);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function getUserConfigMeta(
  db: D1Database,
  userId: string,
): Promise<UserConfigMetaRow | null> {
  const row = await db
    .prepare(
      `SELECT user_id, extension_version, raw_size_bytes, compressed_bytes, chunk_count, sha256, updated_at
       FROM user_configs
       WHERE user_id = ?`,
    )
    .bind(userId)
    .first<UserConfigMetaRow>();
  return row ?? null;
}

export async function putUserConfig(
  db: D1Database,
  params: PutUserConfigParams,
): Promise<UserConfigMetaRow> {
  const { userId, extensionVersion, rawSizeBytes, bytes, sha256, updatedAt } = params;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += USER_CONFIG_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, offset + USER_CONFIG_CHUNK_BYTES);
    chunks.push(uint8ToBase64(slice));
  }

  const statements: D1PreparedStatement[] = [
    db.prepare('DELETE FROM user_config_chunks WHERE user_id = ?').bind(userId),
  ];

  for (let i = 0; i < chunks.length; i++) {
    statements.push(
      db
        .prepare('INSERT INTO user_config_chunks (user_id, chunk_index, data) VALUES (?, ?, ?)')
        .bind(userId, i, chunks[i]),
    );
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO user_configs (
           user_id, extension_version, raw_size_bytes, compressed_bytes, chunk_count, sha256, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET
           extension_version = excluded.extension_version,
           raw_size_bytes = excluded.raw_size_bytes,
           compressed_bytes = excluded.compressed_bytes,
           chunk_count = excluded.chunk_count,
           sha256 = excluded.sha256,
           updated_at = excluded.updated_at`,
      )
      .bind(
        userId,
        extensionVersion,
        rawSizeBytes,
        bytes.byteLength,
        chunks.length,
        sha256,
        updatedAt,
      ),
  );

  await db.batch(statements);

  return {
    user_id: userId,
    extension_version: extensionVersion,
    raw_size_bytes: rawSizeBytes,
    compressed_bytes: bytes.byteLength,
    chunk_count: chunks.length,
    sha256,
    updated_at: updatedAt,
  };
}

export async function getUserConfigSnapshot(
  db: D1Database,
  userId: string,
): Promise<UserConfigSnapshot | null> {
  const [metaResult, chunksResult] = await db.batch([
    db
      .prepare(
        `SELECT user_id, extension_version, raw_size_bytes, compressed_bytes, chunk_count, sha256, updated_at
         FROM user_configs
         WHERE user_id = ?`,
      )
      .bind(userId),
    db
      .prepare(
        `SELECT chunk_index, data
         FROM user_config_chunks
         WHERE user_id = ?
         ORDER BY chunk_index ASC`,
      )
      .bind(userId),
  ]);

  const metaRows = (metaResult.results ?? []) as UserConfigMetaRow[];
  const meta = metaRows[0];
  if (!meta) {
    return null;
  }

  const chunkRows = (chunksResult.results ?? []) as UserConfigChunkRow[];
  if (chunkRows.length !== meta.chunk_count) {
    throw new Error('Stored config chunk count mismatch');
  }

  const decodedChunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (let i = 0; i < chunkRows.length; i++) {
    const row = chunkRows[i];
    if (row.chunk_index !== i) {
      throw new Error('Stored config chunk sequence mismatch');
    }
    const decoded = base64ToUint8(row.data);
    decodedChunks.push(decoded);
    totalBytes += decoded.byteLength;
  }

  if (totalBytes !== meta.compressed_bytes) {
    throw new Error('Stored config compressed size mismatch');
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of decodedChunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { meta, bytes };
}

export async function deleteUserConfig(db: D1Database, userId: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM user_config_chunks WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM user_configs WHERE user_id = ?').bind(userId),
  ]);
}
