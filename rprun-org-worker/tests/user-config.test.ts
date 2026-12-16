// tests/user-config.test.ts
// 插件配置云端同步（/user-config）端到端测试：
// 鉴权、单/多分片 D1 存储、覆盖清理旧分片、用户隔离、校验错误、删除与 CORS。
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { applySchema, truncateAll, seedBoardUser } from './setup';
import { generateCodes } from '../src/services/invite-service';
import { toHex } from '../src/utils/hex';
import { USER_CONFIG_CHUNK_BYTES } from '../src/db/repositories/user-configs.repo';
import { MAX_COMPRESSED_CONFIG_BYTES } from '../src/routes/user-config';
import type { AuthSession } from '../src/types';

async function registerUser(
  boardId: string,
  email: string,
  prunUsername: string,
  companyCode: string,
): Promise<{ accessToken: string; userId: string }> {
  const codes = await generateCodes(env, 1, boardId, boardId);
  const res = await SELF.fetch('http://localhost/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      password: 'password123',
      inviteCode: codes[0].code,
      prunUsername,
      companyCode,
    }),
  });
  if (res.status !== 201) {
    throw new Error(`register failed: ${res.status}`);
  }
  const session = (await res.json()) as AuthSession;
  return { accessToken: session.accessToken, userId: session.user.id };
}

async function gzipBytes(input: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream('gzip'));
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

async function gunzipBytes(input: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'));
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return toHex(new Uint8Array(digest));
}

describe('user-config cloud sync (/user-config)', () => {
  let boardId: string;

  beforeAll(async () => {
    await applySchema(env);
  });

  beforeEach(async () => {
    await truncateAll(env);
    const board = await seedBoardUser(env, 'board@test.local');
    boardId = board.id;
  });

  it('未登录请求返回 401', async () => {
    for (const [method, path] of [
      ['GET', '/user-config/meta'],
      ['GET', '/user-config'],
      ['PUT', '/user-config'],
      ['DELETE', '/user-config'],
    ] as const) {
      const res = await SELF.fetch(`http://localhost${path}`, { method });
      expect(res.status).toBe(401);
    }
  });

  it('空状态 meta 返回 exists:false，下载返回 404 CONFIG_NOT_FOUND', async () => {
    const user = await registerUser(boardId, 'a@test.local', 'user_a', 'CMPA');

    const metaRes = await SELF.fetch('http://localhost/user-config/meta', {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(metaRes.status).toBe(200);
    expect(metaRes.headers.get('Cache-Control')).toBe('no-store');
    expect(await metaRes.json()).toEqual({ exists: false });

    const getRes = await SELF.fetch('http://localhost/user-config', {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(getRes.status).toBe(404);
    const err = (await getRes.json()) as { error: { code: string } };
    expect(err.error.code).toBe('CONFIG_NOT_FOUND');
  });

  it('上传 → 查 meta → 下载往返一致且响应头完整', async () => {
    const user = await registerUser(boardId, 'a@test.local', 'user_a', 'CMPA');
    const payloadObj = {
      type: 'rp-user-data',
      data: { settings: { theme: 'default' }, balanceHistory: { v1: [[1, 2, 3, 4]] } },
    };
    const rawBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
    const compressed = await gzipBytes(rawBytes);
    const digest = await sha256Hex(compressed);

    const putRes = await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        'Content-Type': 'application/octet-stream',
        'X-Extension-Version': '26.12.16',
        'X-Raw-Size': String(rawBytes.byteLength),
        'X-Content-SHA256': digest,
      },
      body: compressed,
    });
    expect(putRes.status).toBe(200);
    const putMeta = (await putRes.json()) as {
      exists: boolean;
      updatedAt: string;
      extensionVersion: string;
      rawSizeBytes: number;
      compressedBytes: number;
      sha256: string;
    };
    expect(putMeta.exists).toBe(true);
    expect(putMeta.extensionVersion).toBe('26.12.16');
    expect(putMeta.rawSizeBytes).toBe(rawBytes.byteLength);
    expect(putMeta.compressedBytes).toBe(compressed.byteLength);
    expect(putMeta.sha256).toBe(digest);
    expect(Number.isNaN(Date.parse(putMeta.updatedAt))).toBe(false);

    const metaRes = await SELF.fetch('http://localhost/user-config/meta', {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(metaRes.status).toBe(200);
    expect(await metaRes.json()).toEqual(putMeta);

    const getRes = await SELF.fetch('http://localhost/user-config', {
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        Origin: 'https://apex.prosperousuniverse.com',
      },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(getRes.headers.get('X-Updated-At')).toBe(putMeta.updatedAt);
    expect(getRes.headers.get('X-Extension-Version')).toBe('26.12.16');
    expect(getRes.headers.get('X-Raw-Size')).toBe(String(rawBytes.byteLength));
    expect(getRes.headers.get('X-Content-SHA256')).toBe(digest);
    expect(getRes.headers.get('Access-Control-Expose-Headers')).toContain('X-Content-SHA256');

    const downloaded = new Uint8Array(await getRes.arrayBuffer());
    expect(await sha256Hex(downloaded)).toBe(digest);
    const restored = JSON.parse(new TextDecoder().decode(await gunzipBytes(downloaded)));
    expect(restored).toEqual(payloadObj);
  });

  it('多分片写入、还原与缩容覆盖清理旧分片', async () => {
    const user = await registerUser(boardId, 'chunk@test.local', 'chunk_u', 'CHK');
    // 构造超过 2 个分片（> 768 KiB）且含合法 gzip 魔数的不可压缩负载以覆盖 3 片分片路径。
    const largePayload = new Uint8Array(USER_CONFIG_CHUNK_BYTES * 2 + 12_345);
    largePayload[0] = 0x1f;
    largePayload[1] = 0x8b;
    for (let i = 2; i < largePayload.length; i++) {
      largePayload[i] = (i * 31 + 17) & 0xff;
    }
    const largeDigest = await sha256Hex(largePayload);

    const putLarge = await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        'Content-Type': 'application/octet-stream',
        'X-Extension-Version': '26.12.16',
        'X-Raw-Size': String(largePayload.byteLength * 3),
        'X-Content-SHA256': largeDigest,
      },
      body: largePayload,
    });
    expect(putLarge.status).toBe(200);

    const countBefore = await env.DB.prepare(
      'SELECT COUNT(*) as cnt FROM user_config_chunks WHERE user_id = ?',
    )
      .bind(user.userId)
      .first<{ cnt: number }>();
    expect(countBefore?.cnt).toBe(3);

    const getLarge = await SELF.fetch('http://localhost/user-config', {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(getLarge.status).toBe(200);
    const downloadedLarge = new Uint8Array(await getLarge.arrayBuffer());
    expect(downloadedLarge.byteLength).toBe(largePayload.byteLength);
    expect(await sha256Hex(downloadedLarge)).toBe(largeDigest);

    // 覆盖为小包（1 片），验证旧分片 1/2 已被原子清理。
    const smallPayload = await gzipBytes(new TextEncoder().encode('{"ok":true}'));
    const smallDigest = await sha256Hex(smallPayload);
    const putSmall = await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        'Content-Type': 'application/octet-stream',
        'X-Extension-Version': '26.12.17',
        'X-Raw-Size': '11',
        'X-Content-SHA256': smallDigest,
      },
      body: smallPayload,
    });
    expect(putSmall.status).toBe(200);

    const countAfter = await env.DB.prepare(
      'SELECT COUNT(*) as cnt FROM user_config_chunks WHERE user_id = ?',
    )
      .bind(user.userId)
      .first<{ cnt: number }>();
    expect(countAfter?.cnt).toBe(1);

    const getSmall = await SELF.fetch('http://localhost/user-config', {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(getSmall.status).toBe(200);
    expect(await sha256Hex(new Uint8Array(await getSmall.arrayBuffer()))).toBe(smallDigest);
  });

  it('不同用户配置严格隔离且删除幂等', async () => {
    const userA = await registerUser(boardId, 'a@test.local', 'user_a', 'CMPA');
    const userB = await registerUser(boardId, 'b@test.local', 'user_b', 'CMPB');

    const gzA = await gzipBytes(new TextEncoder().encode('{"owner":"A"}'));
    await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${userA.accessToken}`,
        'X-Extension-Version': '26.12.16',
        'X-Raw-Size': '13',
        'X-Content-SHA256': await sha256Hex(gzA),
      },
      body: gzA,
    });

    // B 看不到 A 的数据
    const metaB = await SELF.fetch('http://localhost/user-config/meta', {
      headers: { Authorization: `Bearer ${userB.accessToken}` },
    });
    expect(await metaB.json()).toEqual({ exists: false });

    // B 删除空槽位返回 204，不影响 A
    const delB = await SELF.fetch('http://localhost/user-config', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userB.accessToken}` },
    });
    expect(delB.status).toBe(204);

    const metaA = await SELF.fetch('http://localhost/user-config/meta', {
      headers: { Authorization: `Bearer ${userA.accessToken}` },
    });
    expect(((await metaA.json()) as { exists: boolean }).exists).toBe(true);

    // A 删除后 meta 归空，分片清零
    const delA = await SELF.fetch('http://localhost/user-config', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userA.accessToken}` },
    });
    expect(delA.status).toBe(204);

    const metaAAfter = await SELF.fetch('http://localhost/user-config/meta', {
      headers: { Authorization: `Bearer ${userA.accessToken}` },
    });
    expect(await metaAAfter.json()).toEqual({ exists: false });

    const remainingChunks = await env.DB.prepare(
      'SELECT COUNT(*) as cnt FROM user_config_chunks WHERE user_id = ?',
    )
      .bind(userA.userId)
      .first<{ cnt: number }>();
    expect(remainingChunks?.cnt).toBe(0);
  });

  it('校验拦截：空包、非 gzip、SHA256 不匹配、缺 X-Raw-Size、超 5 MiB', async () => {
    const user = await registerUser(boardId, 'val@test.local', 'val_u', 'VAL');
    const auth = { Authorization: `Bearer ${user.accessToken}` };

    // 1. 缺 X-Raw-Size
    const validGz = await gzipBytes(new TextEncoder().encode('{}'));
    const noRawSize = await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: { ...auth, 'X-Extension-Version': '26.12.16' },
      body: validGz,
    });
    expect(noRawSize.status).toBe(400);

    // 2. 空包
    const emptyRes = await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: { ...auth, 'X-Raw-Size': '10' },
      body: new Uint8Array(0),
    });
    expect(emptyRes.status).toBe(400);

    // 3. 非 gzip 魔数
    const plainRes = await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: { ...auth, 'X-Raw-Size': '2' },
      body: new TextEncoder().encode('{}'),
    });
    expect(plainRes.status).toBe(400);
    expect(((await plainRes.json()) as { error: { code: string } }).error.code).toBe('INVALID_GZIP');

    // 4. SHA-256 不匹配
    const badShaRes = await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: {
        ...auth,
        'X-Raw-Size': '2',
        'X-Content-SHA256': '0'.repeat(64),
      },
      body: validGz,
    });
    expect(badShaRes.status).toBe(400);
    expect(((await badShaRes.json()) as { error: { code: string } }).error.code).toBe(
      'CHECKSUM_MISMATCH',
    );

    // 5. 超过 5 MiB 上限（含无 Content-Length 流式传输）
    const huge = new Uint8Array(MAX_COMPRESSED_CONFIG_BYTES + 1);
    huge[0] = 0x1f;
    huge[1] = 0x8b;
    const tooLargeRes = await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: { ...auth, 'X-Raw-Size': String(MAX_COMPRESSED_CONFIG_BYTES + 100) },
      body: huge,
    });
    expect(tooLargeRes.status).toBe(413);
    expect(((await tooLargeRes.json()) as { error: { code: string } }).error.code).toBe(
      'PAYLOAD_TOO_LARGE',
    );

    const chunkSize = 1024 * 1024;
    let emitted = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted > MAX_COMPRESSED_CONFIG_BYTES) {
          controller.close();
          return;
        }
        const buf = new Uint8Array(chunkSize);
        if (emitted === 0) {
          buf[0] = 0x1f;
          buf[1] = 0x8b;
        }
        emitted += buf.byteLength;
        controller.enqueue(buf);
      },
    });
    const streamTooLargeRes = await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: { ...auth, 'X-Raw-Size': String(MAX_COMPRESSED_CONFIG_BYTES + 1024) },
      body: hugeStream,
      // @ts-expect-error duplex is required by undici/Workers for streaming Request bodies
      duplex: 'half',
    });
    expect(streamTooLargeRes.status).toBe(413);
    expect(((await streamTooLargeRes.json()) as { error: { code: string } }).error.code).toBe(
      'PAYLOAD_TOO_LARGE',
    );
  });

  it('CORS 预检放行自定义同步请求头', async () => {
    const preflight = await SELF.fetch('http://localhost/user-config', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://apex.prosperousuniverse.com',
        'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers':
          'Authorization, Content-Type, X-Extension-Version, X-Raw-Size, X-Content-SHA256',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(
      'https://apex.prosperousuniverse.com',
    );
    const allowedHeaders = (preflight.headers.get('Access-Control-Allow-Headers') ?? '').toLowerCase();
    expect(allowedHeaders).toContain('x-extension-version');
    expect(allowedHeaders).toContain('x-raw-size');
    expect(allowedHeaders).toContain('x-content-sha256');

    // 伪造前缀域名不得被放行。
    const evilPreflight = await SELF.fetch('http://localhost/user-config', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://apex.prosperousuniverse.com.evil.com',
        'Access-Control-Request-Method': 'PUT',
      },
    });
    expect(evilPreflight.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('分片损坏（缺片）时下载返回 500 CONFIG_CORRUPT', async () => {
    const user = await registerUser(boardId, 'corrupt@test.local', 'corrupt_u', 'CRP');
    const gz = await gzipBytes(new TextEncoder().encode('{"a":1}'));
    const digest = await sha256Hex(gz);

    const putRes = await SELF.fetch('http://localhost/user-config', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        'X-Raw-Size': '7',
        'X-Content-SHA256': digest.toUpperCase(),
      },
      body: gz,
    });
    expect(putRes.status).toBe(200);
    const meta = (await putRes.json()) as { extensionVersion: string; sha256: string };
    expect(meta.extensionVersion).toBe('unknown');
    expect(meta.sha256).toBe(digest);

    // 模拟数据库异常丢失分片行。
    await env.DB.prepare('DELETE FROM user_config_chunks WHERE user_id = ?').bind(user.userId).run();

    const getRes = await SELF.fetch('http://localhost/user-config', {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(getRes.status).toBe(500);
    expect(((await getRes.json()) as { error: { code: string } }).error.code).toBe(
      'CONFIG_CORRUPT',
    );
  });
});
