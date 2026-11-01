-- 安全日志表
CREATE TABLE IF NOT EXISTS sc_security_logs (
    id          BIGSERIAL PRIMARY KEY,
    user_id     BIGINT NOT NULL DEFAULT 0,
    username    VARCHAR(64) DEFAULT '',
    action      VARCHAR(32) NOT NULL,
    resource    VARCHAR(256) DEFAULT '',
    ip          VARCHAR(64) DEFAULT '',
    ua          VARCHAR(256) DEFAULT '',
    status      VARCHAR(16) NOT NULL DEFAULT 'success',
    detail      TEXT DEFAULT '',
    created_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_seclog_user    ON sc_security_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_seclog_action  ON sc_security_logs(action);
CREATE INDEX IF NOT EXISTS idx_seclog_created ON sc_security_logs(created_at DESC);
