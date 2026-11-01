package service

import (
	"context"
	"testing"

	"gorm.io/datatypes"

	"scloud/internal/models"
)

// fakeSettingRepo 内存版 SettingRepository,供写路径语义测试使用。
type fakeSettingRepo struct {
	store map[string]datatypes.JSON
}

func newFakeSettingRepo() *fakeSettingRepo {
	return &fakeSettingRepo{store: make(map[string]datatypes.JSON)}
}

func (f *fakeSettingRepo) Get(_ context.Context, key string) (*models.Setting, error) {
	v, ok := f.store[key]
	if !ok {
		return nil, nil
	}
	return &models.Setting{Key: key, Value: v}, nil
}

func (f *fakeSettingRepo) GetAll(_ context.Context) ([]*models.Setting, error) {
	out := make([]*models.Setting, 0, len(f.store))
	for k, v := range f.store {
		out = append(out, &models.Setting{Key: k, Value: v})
	}
	return out, nil
}

func (f *fakeSettingRepo) Set(_ context.Context, s *models.Setting) error {
	if f.store == nil {
		f.store = make(map[string]datatypes.JSON)
	}
	f.store[s.Key] = s.Value
	return nil
}

func (f *fakeSettingRepo) Delete(_ context.Context, key string) error {
	delete(f.store, key)
	return nil
}

// ============================================================================
// 敏感设置项测试 (SENS-001 ~)
//
// 背景(K11):锁屏 PIN 的 bcrypt 哈希与第三方 API Key 此前后端会随
// GET /admin/system/settings 全量明文下发,并在每次写入时原文入日志。
// PIN 空间只有 4-8 位数字,哈希外泄即可离线爆破;API Key 是长期凭据。
// ============================================================================

// newSettingServiceWithFakeRepo 构造带内存 repo 的完整实例(可走写路径)。
func newSettingServiceWithFakeRepo() *settingService {
	s := &settingService{
		repo:   newFakeSettingRepo(),
		schema: make(map[string]SettingMeta),
		cache:  make(map[string]string),
	}
	s.initSchema()
	s.assignGroups()
	return s
}

// SENS-001: 敏感项清单必须恰好是"本身就是凭据或凭据派生值"的那几项。
//
// 用正向+反向双断言:漏标会让该值继续外泄,错标会把普通配置变成
// "管理页改不动"(留空即不修改),两者都是回归。
func TestSettingSchema_SensitiveKeysExact(t *testing.T) {
	s := newSchemaOnlyService()

	want := map[string]bool{
		"LOCKSCREEN_PIN":  true, // bcrypt 哈希,可离线爆破 4-8 位 PIN
		"WEATHER_API_KEY": true, // 长期有效的第三方凭据
	}
	if len(want) == 0 {
		t.Fatal("want 为空,测试无意义")
	}
	for key := range want {
		if !s.IsSensitive(key) {
			t.Errorf("%s 应标记为敏感项(值不得明文下发/入日志)", key)
		}
	}

	// 反向:除上述两项外不得再有敏感项(错标会让普通配置留空即不修改)。
	var extra []string
	for key, meta := range s.schema {
		if meta.Sensitive && !want[key] {
			extra = append(extra, key)
		}
	}
	if len(extra) > 0 {
		t.Errorf("多标了敏感项(会让这些配置留空即不修改): %v", extra)
	}

	// 未知 key 不得判为敏感(不影响既有行为)。
	if s.IsSensitive("NOT_A_KEY") {
		t.Error("未知 key 不应判为敏感")
	}
}

// SENS-002: 写路径对占位符必须"不修改"语义。
//
// 管理页的交互是"拉取配置 → 原样保存":GET 返回的是占位符,若 PATCH 把占位符
// 当真值写回去,一次普通的保存就会毁掉真实的 PIN 哈希 / API Key。
func TestSettingSet_SensitiveMaskKeepsValue(t *testing.T) {
	s := newSettingServiceWithFakeRepo()
	const real = "$2a$10$somebcrypthashvalue"

	if err := s.Set("LOCKSCREEN_PIN", real); err != nil {
		t.Fatalf("set real value failed: %v", err)
	}
	if got := s.GetString("LOCKSCREEN_PIN", ""); got != real {
		t.Fatalf("stored = %q, want %q", got, real)
	}

	// 传入占位符 → 原值保持
	if err := s.Set("LOCKSCREEN_PIN", SettingMaskPlaceholder); err != nil {
		t.Fatalf("set mask failed: %v", err)
	}
	if got := s.GetString("LOCKSCREEN_PIN", ""); got != real {
		t.Errorf("占位符写入后原值被破坏: got %q, want %q", got, real)
	}

	// 传入新值 → 正常覆盖
	const updated = "$2a$10$anotherhash"
	if err := s.Set("LOCKSCREEN_PIN", updated); err != nil {
		t.Fatalf("set new value failed: %v", err)
	}
	if got := s.GetString("LOCKSCREEN_PIN", ""); got != updated {
		t.Errorf("新值未生效: got %q, want %q", got, updated)
	}

	// BatchSet 同样遵守:占位符项被跳过,其余项照常写入。
	if err := s.BatchSet(map[string]string{
		"LOCKSCREEN_PIN": SettingMaskPlaceholder,
		"BRAND_NAME":     "新站点名",
	}); err != nil {
		t.Fatalf("batch set failed: %v", err)
	}
	if got := s.GetString("LOCKSCREEN_PIN", ""); got != updated {
		t.Errorf("BatchSet 后敏感项被改写: got %q", got)
	}
	if got := s.GetString("BRAND_NAME", ""); got != "新站点名" {
		t.Errorf("BatchSet 后普通项未生效: got %q", got)
	}
}

// SENS-003: 非敏感项不受占位符语义影响(占位符就是普通字符串)。
func TestSettingSet_NonSensitiveMaskIsNormalValue(t *testing.T) {
	s := newSettingServiceWithFakeRepo()
	if err := s.Set("BRAND_NAME", SettingMaskPlaceholder); err != nil {
		t.Fatalf("set failed: %v", err)
	}
	if got := s.GetString("BRAND_NAME", "SCloud"); got != SettingMaskPlaceholder {
		t.Errorf("非敏感项应原样写入: got %q", got)
	}
}
