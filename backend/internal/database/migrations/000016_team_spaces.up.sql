-- 团队空间:管理员创建的协作工作区(与用户组不同,组是权限载体,空间是具体单元)。
CREATE TABLE IF NOT EXISTS sc_team_spaces (
    id          BIGINT PRIMARY KEY,
    name        VARCHAR(64) UNIQUE NOT NULL,
    description VARCHAR(255) NOT NULL DEFAULT '',
    owner_id    BIGINT NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ DEFAULT NOW(),
    updated_at  TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ts_owner ON sc_team_spaces(owner_id);

-- 团队空间成员关联:多对多。
CREATE TABLE IF NOT EXISTS sc_team_space_members (
    team_space_id BIGINT NOT NULL REFERENCES sc_team_spaces(id) ON DELETE CASCADE,
    user_id       BIGINT NOT NULL REFERENCES sc_users(id) ON DELETE CASCADE,
    PRIMARY KEY (team_space_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_tsm_user ON sc_team_space_members(user_id);
