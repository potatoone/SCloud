-- 000001_init.up.sql
-- SCloud 初始数据库迁移:创建全部表结构与索引

-- ============================================================
-- 用户与组织
-- ============================================================

CREATE TABLE sc_users (
    id          BIGINT PRIMARY KEY,
    username    VARCHAR(64) UNIQUE NOT NULL,
    email       VARCHAR(128) UNIQUE,
    password    VARCHAR(128) NOT NULL,
    nickname    VARCHAR(64),
    avatar      VARCHAR(256),
    status      SMALLINT DEFAULT 1,
    role        VARCHAR(16) DEFAULT 'user',
    quota_bytes BIGINT DEFAULT 0,
    used_bytes  BIGINT DEFAULT 0,
    created_at  TIMESTAMPTZ DEFAULT NOW(),
    updated_at  TIMESTAMPTZ DEFAULT NOW(),
    last_login  TIMESTAMPTZ
);

CREATE TABLE sc_groups (
    id          BIGINT PRIMARY KEY,
    name        VARCHAR(64) UNIQUE NOT NULL,
    created_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE sc_user_groups (
    user_id    BIGINT NOT NULL REFERENCES sc_users(id) ON DELETE CASCADE,
    group_id   BIGINT NOT NULL REFERENCES sc_groups(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, group_id)
);
CREATE INDEX idx_ug_group ON sc_user_groups(group_id);

-- ============================================================
-- 存储后端
-- ============================================================

CREATE TABLE sc_storage_backends (
    id          VARCHAR(32) PRIMARY KEY,
    name        VARCHAR(64) NOT NULL,
    driver      VARCHAR(16) NOT NULL,
    config      JSONB NOT NULL,
    mount_path  VARCHAR(256) NOT NULL,
    is_default  BOOLEAN DEFAULT FALSE,
    created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================
-- 文件元数据
-- ============================================================

CREATE TABLE sc_nodes (
    id            BIGINT PRIMARY KEY,
    parent_id     BIGINT,
    name          VARCHAR(255) NOT NULL,
    path          VARCHAR(1024) NOT NULL,
    is_dir        BOOLEAN NOT NULL DEFAULT FALSE,
    size_bytes    BIGINT DEFAULT 0,
    storage_path  VARCHAR(512),
    storage_id    VARCHAR(32) NOT NULL,
    mime          VARCHAR(128),
    ext           VARCHAR(32),
    sha256        VARCHAR(64),
    owner_id      BIGINT NOT NULL REFERENCES sc_users(id),
    created_at    TIMESTAMPTZ DEFAULT NOW(),
    updated_at    TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (parent_id, name),
    UNIQUE (sha256, storage_id)
);
CREATE INDEX idx_nodes_parent ON sc_nodes(parent_id);
CREATE INDEX idx_nodes_owner ON sc_nodes(owner_id);
CREATE INDEX idx_nodes_path ON sc_nodes(path);
CREATE INDEX idx_nodes_sha ON sc_nodes(sha256);

CREATE TABLE sc_node_versions (
    id            BIGINT PRIMARY KEY,
    node_id       BIGINT NOT NULL REFERENCES sc_nodes(id) ON DELETE CASCADE,
    sha256        VARCHAR(64) NOT NULL,
    storage_path  VARCHAR(512) NOT NULL,
    size_bytes    BIGINT,
    created_by    BIGINT,
    created_at    TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_versions_node ON sc_node_versions(node_id, created_at DESC);

-- ============================================================
-- 权限表
-- ============================================================

CREATE TABLE sc_acl_users (
    id        BIGINT PRIMARY KEY,
    node_id   BIGINT NOT NULL REFERENCES sc_nodes(id) ON DELETE CASCADE,
    user_id   BIGINT NOT NULL REFERENCES sc_users(id) ON DELETE CASCADE,
    perm      SMALLINT NOT NULL,
    UNIQUE (node_id, user_id)
);

CREATE TABLE sc_acl_groups (
    id        BIGINT PRIMARY KEY,
    node_id   BIGINT NOT NULL REFERENCES sc_nodes(id) ON DELETE CASCADE,
    group_id  BIGINT NOT NULL REFERENCES sc_groups(id) ON DELETE CASCADE,
    perm      SMALLINT NOT NULL,
    UNIQUE (node_id, group_id)
);

-- ============================================================
-- 分享表
-- ============================================================

CREATE TABLE sc_shares (
    id            BIGINT PRIMARY KEY,
    node_id       BIGINT NOT NULL REFERENCES sc_nodes(id),
    owner_id      BIGINT NOT NULL REFERENCES sc_users(id),
    token         VARCHAR(64) UNIQUE NOT NULL,
    password      VARCHAR(128),
    expire_at     TIMESTAMPTZ,
    max_downloads INT,
    downloads     INT DEFAULT 0,
    is_dir        BOOLEAN,
    created_at    TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_shares_owner ON sc_shares(owner_id);

CREATE TABLE sc_share_visits (
    id          BIGINT PRIMARY KEY,
    share_id    BIGINT NOT NULL REFERENCES sc_shares(id) ON DELETE CASCADE,
    ip          VARCHAR(64),
    ua          VARCHAR(256),
    visited_at  TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_share_visits_share ON sc_share_visits(share_id, visited_at DESC);

-- ============================================================
-- 收藏
-- ============================================================

CREATE TABLE sc_favorites (
    user_id BIGINT NOT NULL REFERENCES sc_users(id) ON DELETE CASCADE,
    node_id BIGINT NOT NULL REFERENCES sc_nodes(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (user_id, node_id)
);

-- ============================================================
-- 回收站
-- ============================================================

CREATE TABLE sc_recycle (
    id          BIGINT PRIMARY KEY,
    node_id     BIGINT NOT NULL,
    path        VARCHAR(1024) NOT NULL,
    deleted_by  BIGINT NOT NULL,
    deleted_at  TIMESTAMPTZ DEFAULT NOW(),
    expire_at   TIMESTAMPTZ
);
CREATE INDEX idx_recycle_user ON sc_recycle(deleted_by);
CREATE INDEX idx_recycle_expire ON sc_recycle(expire_at);

-- ============================================================
-- 会话
-- ============================================================

CREATE TABLE sc_sessions (
    id          VARCHAR(64) PRIMARY KEY,
    user_id     BIGINT NOT NULL REFERENCES sc_users(id) ON DELETE CASCADE,
    ip          VARCHAR(64),
    ua          VARCHAR(256),
    created_at  TIMESTAMPTZ DEFAULT NOW(),
    expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX idx_sessions_user ON sc_sessions(user_id);

-- ============================================================
-- WebDAV 应用密码
-- ============================================================

CREATE TABLE sc_app_passwords (
    id           BIGINT PRIMARY KEY,
    user_id      BIGINT NOT NULL REFERENCES sc_users(id) ON DELETE CASCADE,
    name         VARCHAR(64) NOT NULL,
    password     VARCHAR(128) NOT NULL,
    last_used_at TIMESTAMPTZ,
    created_at   TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================
-- OAuth 外部身份
-- ============================================================

CREATE TABLE sc_external_identities (
    id           BIGINT PRIMARY KEY,
    user_id      BIGINT NOT NULL REFERENCES sc_users(id) ON DELETE CASCADE,
    provider     VARCHAR(32) NOT NULL,
    external_id  VARCHAR(128) NOT NULL,
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (provider, external_id)
);
CREATE INDEX idx_ext_user ON sc_external_identities(user_id);

-- ============================================================
-- 统计快照
-- ============================================================

CREATE TABLE sc_stats_snapshots (
    id             BIGINT PRIMARY KEY,
    snapshot_type  VARCHAR(32) NOT NULL,
    target_id      BIGINT,
    stats          JSONB NOT NULL,
    created_at     TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_snapshot_type_time ON sc_stats_snapshots(snapshot_type, created_at DESC);
CREATE INDEX idx_snapshot_target ON sc_stats_snapshots(snapshot_type, target_id, created_at DESC);

-- ============================================================
-- 系统设置
-- ============================================================

CREATE TABLE sc_settings (
    key   VARCHAR(64) PRIMARY KEY,
    value JSONB
);
