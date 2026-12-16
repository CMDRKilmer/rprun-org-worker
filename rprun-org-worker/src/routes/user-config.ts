// src/routes/user-config.ts
// 插件配置云端同步路由：按登录用户 userId 单槽存取 gzip 压缩后的脱敏 userData。
// Worker 不解析业务 JSON，仅校验 gzip 魔数、体积上限与 SHA-256，
// 通过 D1 分片表（384 KiB/片）绕过 D1 单行 1 MiB 上限。
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Env } from '../config';
import type { ContextVars } from '../types';
import { authMiddleware } from '../middleware/jwt';
import { rateLimit } from '../middleware/rate-limit';
import { apiError } from '../utils/http-error';
import { toHex } from '../utils/hex';
import {
  deleteUserConfig,
  getUserConfigMeta,
  getUserConfigSnapshot,
  putUserConfig,
  type UserConfigMetaRow,
} from '../db/repositories/user-configs.repo';

// 压缩后单次上限 5 MiB（等价约 25–50 MiB 原始 JSON，最多 14 个 D1 分片）。
export const MAX_COMPRESSED_CONFIG_BYTES = 5 * 1024 * 1024;
// 原始未压缩大小头合理上限（50 MiB）。
export const MAX_RAW_CONFIG_BYTES = 50 * 1024 * 1024;
const MAX_EXTENSION_VERSION_LENGTH = 64;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const userConfig = new Hono<{ Bindings: Env; Variables: ContextVars }>();

userConfig.use('*', authMiddleware);

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return toHex(new Uint8Array(digest));
}

function formatMeta(row: UserConfigMetaRow) {
  return {
    exists: true as const,
    updatedAt: row.updated_at,
    extensionVersion: row.extension_version,
    rawSizeBytes: row.raw_size_bytes,
    compressedBytes: row.compressed_bytes,
    sha256: row.sha256,
  };
}

function parseRawSizeHeader(value: string | undefined): number {
  const trimmed = (value ?? '').trim();
  if (!/^\d+$/.test(trimmed)) {
    throw apiError('VALIDATION_ERROR', 'Missing or invalid X-Raw-Size header', 400);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_RAW_CONFIG_BYTES) {
    throw apiError('VALIDATION_ERROR', 'X-Raw-Size out of allowed range', 400);
  }
  return parsed;
}

function parseExtensionVersionHeader(value: string | undefined): string {
  const trimmed = (value ?? '').trim();
  if (trimmed.length === 0) {
    return 'unknown';
  }
  if (trimmed.length > MAX_EXTENSION_VERSION_LENGTH) {
    throw apiError('VALIDATION_ERROR', 'X-Extension-Version header too long', 400);
  }
  return trimmed;
}

async function readBodyWithLimit(req: Request, maxBytes: number): Promise<Uint8Array> {
  const stream = req.body;
  if (stream === null) {
    return new Uint8Array(0);
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw apiError(
          'PAYLOAD_TOO_LARGE',
          'Compressed config exceeds 5 MiB limit',
          413,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

// GET /user-config/meta → 查询当前用户云端快照元信息（不拉正文）。
userConfig.get('/meta', async (c) => {
  c.header('Cache-Control', 'no-store');
  const meta = await getUserConfigMeta(c.env.DB, c.var.userId);
  if (!meta) {
    return c.json({ exists: false }, 200 as ContentfulStatusCode);
  }
  return c.json(formatMeta(meta), 200 as ContentfulStatusCode);
});

// PUT /user-config → 上传覆盖当前用户云端配置（gzip 原始字节流）。
userConfig.put(
  '/',
  rateLimit({ key: 'user-config-put', max: 30, window: 3600 }),
  async (c) => {
    const contentLengthHeader = c.req.header('Content-Length');
    if (contentLengthHeader !== undefined && /^\d+$/.test(contentLengthHeader.trim())) {
      const declaredLength = Number(contentLengthHeader.trim());
      if (declaredLength > MAX_COMPRESSED_CONFIG_BYTES) {
        throw apiError(
          'PAYLOAD_TOO_LARGE',
          'Compressed config exceeds 5 MiB limit',
          413,
        );
      }
    }

    const rawSizeBytes = parseRawSizeHeader(c.req.header('X-Raw-Size'));
    const extensionVersion = parseExtensionVersionHeader(c.req.header('X-Extension-Version'));
    const expectedShaHeader = c.req.header('X-Content-SHA256')?.trim();
    if (
      expectedShaHeader !== undefined &&
      expectedShaHeader.length > 0 &&
      !SHA256_HEX_RE.test(expectedShaHeader)
    ) {
      throw apiError('VALIDATION_ERROR', 'Invalid X-Content-SHA256 header', 400);
    }

    const bytes = await readBodyWithLimit(c.req.raw, MAX_COMPRESSED_CONFIG_BYTES);
    if (bytes.byteLength === 0) {
      throw apiError('VALIDATION_ERROR', 'Empty config payload', 400);
    }
    // 校验 gzip 魔数（1f 8b），避免明文或损坏数据写入。
    if (bytes.byteLength < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
      throw apiError('INVALID_GZIP', 'Config payload must be gzip-compressed', 400);
    }

    const actualSha256 = await computeSha256Hex(bytes);
    if (
      expectedShaHeader !== undefined &&
      expectedShaHeader.length > 0 &&
      expectedShaHeader.toLowerCase() !== actualSha256
    ) {
      throw apiError('CHECKSUM_MISMATCH', 'Content SHA-256 mismatch', 400);
    }

    const saved = await putUserConfig(c.env.DB, {
      userId: c.var.userId,
      extensionVersion,
      rawSizeBytes,
      bytes,
      sha256: actualSha256,
      updatedAt: new Date().toISOString(),
    });

    return c.json(formatMeta(saved), 200 as ContentfulStatusCode);
  },
);

// GET /user-config → 下载当前用户完整 gzip 配置字节流。
userConfig.get('/', async (c) => {
  let snapshot;
  try {
    snapshot = await getUserConfigSnapshot(c.env.DB, c.var.userId);
  } catch (err) {
    console.error('[user-config] corrupt snapshot for user', c.var.userId, err);
    throw apiError('CONFIG_CORRUPT', 'Stored cloud config is corrupt', 500);
  }
  if (!snapshot) {
    throw apiError('CONFIG_NOT_FOUND', 'No cloud config found', 404);
  }

  const { meta, bytes } = snapshot;
  c.header('Content-Type', 'application/octet-stream');
  c.header('Content-Length', String(bytes.byteLength));
  c.header('Cache-Control', 'no-store');
  c.header('X-Updated-At', meta.updated_at);
  c.header('X-Extension-Version', meta.extension_version);
  c.header('X-Raw-Size', String(meta.raw_size_bytes));
  c.header('X-Content-SHA256', meta.sha256);

  const responseBytes = new Uint8Array(bytes.byteLength);
  responseBytes.set(bytes);
  return c.body(responseBytes.buffer, 200 as ContentfulStatusCode);
});

// DELETE /user-config → 删除当前用户云端配置（幂等）。
userConfig.delete(
  '/',
  rateLimit({ key: 'user-config-delete', max: 30, window: 3600 }),
  async (c) => {
    await deleteUserConfig(c.env.DB, c.var.userId);
    return c.body(null, 204 as ContentfulStatusCode);
  },
);

export default userConfig;
