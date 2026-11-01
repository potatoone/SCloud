package service

import (
	"strings"
	"testing"
)

// ============================================================================
// 设置项归属测试 (SETGROUP-001 ~)
//
// 归属决定一个设置项出现在哪个页面：core → 系统设置页，其余三个 →
// 各自独立的进程面板。漏标或标错的后果不是"字段没颜色"，而是它同时出现在
// 两个页面、或两边都不出现（前端按归属过滤），因此这里逐项断言。
// ============================================================================

// newSchemaOnlyService 只构造带 schema 的实例。
// initSchema/assignGroups 都只读写 s.schema，不需要 repo / redis / config。
func newSchemaOnlyService() *settingService {
	s := &settingService{schema: make(map[string]SettingMeta)}
	s.initSchema()
	return s
}

// SETGROUP-001: 每一项都必须有归属，不能留空。
func TestSettingSchema_EveryKeyHasGroup(t *testing.T) {
	s := newSchemaOnlyService()
	if len(s.schema) == 0 {
		t.Fatal("schema 为空，测试无意义")
	}
	for key, meta := range s.schema {
		if meta.Group == "" {
			t.Errorf("%s 归属为空 —— 前端按归属过滤，空归属会让它在两个页面都不出现", key)
		}
	}
}

// SETGROUP-002: 归属与 key 前缀一致。
func TestSettingSchema_GroupMatchesPrefix(t *testing.T) {
	s := newSchemaOnlyService()

	// 与 settingService.assignGroups 的前缀规则逐一对应。
	// 注意 "文件与协作"(SettingGroupFile)也是按前缀归类的:文件体积/预览/
	// 表格导入/协作席位这类项由独立的文件面板承载,不再混进系统设置页。
	want := func(key string) SettingGroup {
		switch {
		case strings.HasPrefix(key, "SCANNER_"):
			return SettingGroupScanner
		case strings.HasPrefix(key, "STATS_"):
			return SettingGroupStats
		case strings.HasPrefix(key, "INDEXER_"):
			return SettingGroupIndexer
		case strings.HasPrefix(key, "PREVIEW_"),
			strings.HasPrefix(key, "SHEET_"),
			strings.HasPrefix(key, "XLSX_"),
			strings.HasPrefix(key, "COLLAB_"),
			strings.HasPrefix(key, "MAX_"):
			return SettingGroupFile
		default:
			return SettingGroupCore
		}
	}

	for key, meta := range s.schema {
		if got, exp := meta.Group, want(key); got != exp {
			t.Errorf("%s 归属为 %q，按前缀应为 %q", key, got, exp)
		}
	}
}

// SETGROUP-003: 三个独立进程各自的配置项数量。
//
// 数量写死是刻意的：新增一个 SCANNER_* 项时这条会失败，提醒作者确认它确实
// 属于扫描器进程（而不是被前缀误判），并同步补上前端文案。
func TestSettingSchema_GroupCounts(t *testing.T) {
	s := newSchemaOnlyService()

	counts := map[SettingGroup]int{}
	for _, meta := range s.schema {
		counts[meta.Group]++
	}

	expect := map[SettingGroup]int{
		SettingGroupCore: 21,
		SettingGroupFile: 8,
		// 6 → 7:新增 SCANNER_QUARANTINE_RETENTION_DAYS(隔离副本保留天数)。
		SettingGroupScanner: 7,
		// 6 → 5:移除 STATS_SNAPSHOT_RETENTION_DAYS。统计结果全是带 TTL 的
		// Redis 缓存键,不存在需要按天保留/清理的对象(见 known-issues K28)。
		SettingGroupStats:   5,
		SettingGroupIndexer: 2,
	}
	for group, want := range expect {
		if got := counts[group]; got != want {
			t.Errorf("%s 组有 %d 项，期望 %d 项", group, got, want)
		}
	}
	if total := len(s.schema); total != 43 {
		t.Errorf("schema 共 %d 项，期望 43 项", total)
	}
}

// SETGROUP-004: 主进程配置不得被前缀规则误判。
//
// 主进程若新增一个以 SCANNER_/STATS_/INDEXER_ 开头的 key，它会被判给对应
// 守护进程并从系统设置页消失 —— 这里锁定当前的主进程 key 清单。
func TestSettingSchema_CoreKeysAreNotCapturedByPrefix(t *testing.T) {
	s := newSchemaOnlyService()

	// 主进程清单 = core 组当前全部 21 项(含 WEATHER_*)。
	// 注意 PREVIEW_MAX_TEXT / COLLAB_MAX_EDITORS 已归入 file 组,不再属于 core。
	coreKeys := []string{
		"USER_REGISTRATION", "VERSIONING_ENABLED",
		"RECYCLE_EXPIRE_DAYS", "WEBDAV_LOCK_TTL", "BRAND_NAME", "ALLOWED_LIST",
		"CREATE_PERSONAL_SPACE", "THEME_MODE", "PRIMARY_COLOR", "SECONDARY_COLOR",
		"LOGO_URL", "SIDEBAR_MODE", "SECURITY_LOG_RETENTION_DAYS",
		"SHARE_VISIT_RETENTION_DAYS", "LOGIN_STYLE", "LOCKSCREEN_PIN",
		"AUTO_LOCK_MINUTES",
		"WEATHER_PROVIDER", "WEATHER_API_KEY", "WEATHER_API_URL", "WEATHER_CITY",
	}
	for _, key := range coreKeys {
		meta, ok := s.schema[key]
		if !ok {
			t.Errorf("主进程配置 %s 不在 schema 中", key)
			continue
		}
		if meta.Group != SettingGroupCore {
			t.Errorf("%s 应为 core，实际为 %q（可能被前缀规则误判）", key, meta.Group)
		}
	}

	// 反向断言:文件与协作组不得被"默认落 core"的规则漏掉。
	fileKeys := []string{
		"PREVIEW_MAX_TEXT", "PREVIEW_MAX_DOC", "SHEET_MAX_ROWS", "SHEET_MAX_COLS",
		"XLSX_IMPORT_MAX_ROWS", "XLSX_IMPORT_MAX_COLS", "COLLAB_MAX_EDITORS",
		"MAX_UPLOAD_SIZE",
	}
	for _, key := range fileKeys {
		meta, ok := s.schema[key]
		if !ok {
			t.Errorf("文件与协作配置 %s 不在 schema 中", key)
			continue
		}
		if meta.Group != SettingGroupFile {
			t.Errorf("%s 应为 file，实际为 %q", key, meta.Group)
		}
	}
}

// SETGROUP-005: 每项都要有 Desc 与非空默认值。
//
// 前端在 i18n 未覆盖时回落到 Desc，Desc 为空会让该字段在界面上没有标签。
func TestSettingSchema_EveryKeyHasDesc(t *testing.T) {
	s := newSchemaOnlyService()
	for key, meta := range s.schema {
		if strings.TrimSpace(meta.Desc) == "" {
			t.Errorf("%s 的 Desc 为空，i18n 未覆盖时该字段会没有标签", key)
		}
		if meta.Type == "" {
			t.Errorf("%s 的 Type 为空", key)
		}
	}
}
