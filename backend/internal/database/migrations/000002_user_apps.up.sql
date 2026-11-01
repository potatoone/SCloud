-- 000002_user_apps.up.sql
-- 用户自定义应用表(用户在 KodBox 风格工作台添加的 iframe 应用)
-- 注意:migrations/* 归 CONTRACT 独占,本文件按文档定义创建,待 CONTRACT 确认。

CREATE TABLE sc_user_apps (
    id              VARCHAR(64) PRIMARY KEY,
    user_id         BIGINT NOT NULL REFERENCES sc_users(id) ON DELETE CASCADE,
    name            VARCHAR(64) NOT NULL,
    icon            VARCHAR(256),
    url             VARCHAR(1024) NOT NULL,
    enable_file_api BOOLEAN DEFAULT FALSE,
    sort_order      INT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    updated_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_user_apps_user ON sc_user_apps(user_id, sort_order);
