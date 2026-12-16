-- ============ 012_user_configs.sql ============
-- 插件配置云端同步表：按 user_id 单槽存储全量脱敏 userData（前端 gzip 压缩）。
-- 为规避 D1 单行 1 MB 限制及 BLOB 参数 JSON 序列化膨胀，正文按 384 KB 原始字节
-- 切片后以 base64 TEXT（每片 <= 512 KB）存入 user_config_chunks，由 db.batch 原子替换。

CREATE TABLE IF NOT EXISTS user_configs (
  user_id           TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  extension_version TEXT NOT NULL,
  raw_size_bytes    INTEGER NOT NULL,
  compressed_bytes  INTEGER NOT NULL,
  chunk_count       INTEGER NOT NULL,
  sha256            TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_config_chunks (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  data        TEXT NOT NULL,
  PRIMARY KEY (user_id, chunk_index)
);
