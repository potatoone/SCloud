-- 应用密码增强(R3#4):支持只读 / 有效期 / 路径前缀 / scope。
-- 默认向后兼容:全部只读=false、scope=all;PathPrefix 默认空串。
-- migrate 层在 SQLite 下会自动将 TIMESTAMPTZ 转换为 TIMESTAMP,并剥离 IF NOT EXISTS,双引擎安全。
ALTER TABLE sc_app_passwords ADD COLUMN IF NOT EXISTS scope VARCHAR(32) NOT NULL DEFAULT 'all';
ALTER TABLE sc_app_passwords ADD COLUMN IF NOT EXISTS read_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE sc_app_passwords ADD COLUMN IF NOT EXISTS path_prefix VARCHAR(512) NOT NULL DEFAULT '';
ALTER TABLE sc_app_passwords ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
