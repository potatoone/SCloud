package handler

import (
	"testing"
	"time"
)

// ============================================================================
// 列表筛选参数解析测试 (QPARSE-001 ~)
//
// 日期边界的语义错一次不会报错,只会静默漏数据 —— 例如把上界当成闭区间,
// "截止 09-19" 会漏掉 09-19 全天产生的记录,而结果看起来只是"这天没数据"。
// 因此这里的每个边界都单独断言。
// ============================================================================

// QPARSE-001: 空参数表示不施加边界。
func TestParseTimeBound_Empty(t *testing.T) {
	for _, raw := range []string{"", "   ", "\t"} {
		for _, end := range []bool{false, true} {
			got, err := parseTimeBound(raw, end)
			if err != nil {
				t.Errorf("parseTimeBound(%q, end=%v) 不应报错: %v", raw, end, err)
			}
			if got != nil {
				t.Errorf("parseTimeBound(%q, end=%v) 应返回 nil,got %v", raw, end, got)
			}
		}
	}
}

// QPARSE-002: 纯日期作为下界 → 当天 UTC 零点。
func TestParseTimeBound_DateOnlyAsStart(t *testing.T) {
	got, err := parseTimeBound("2026-09-19", false)
	if err != nil {
		t.Fatalf("不应报错: %v", err)
	}
	want := time.Date(2026, 9, 19, 0, 0, 0, 0, time.UTC)
	if got == nil || !got.Equal(want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

// QPARSE-003: 纯日期作为上界 → **次日** UTC 零点(左闭右开)。
//
// 这是本文件存在的主要理由。若换成当天零点,"截止 09-19" 会把 09-19
// 00:00 之后的记录全部漏掉。
func TestParseTimeBound_DateOnlyAsEndIsNextDay(t *testing.T) {
	got, err := parseTimeBound("2026-09-19", true)
	if err != nil {
		t.Fatalf("不应报错: %v", err)
	}
	want := time.Date(2026, 9, 20, 0, 0, 0, 0, time.UTC)
	if got == nil || !got.Equal(want) {
		t.Errorf("got %v, want %v(次日零点)", got, want)
	}
}

// QPARSE-004: 月末作为上界要跨月,不能只加 24 小时。
func TestParseTimeBound_EndOfMonth(t *testing.T) {
	got, err := parseTimeBound("2026-09-30", true)
	if err != nil {
		t.Fatalf("不应报错: %v", err)
	}
	want := time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)
	if got == nil || !got.Equal(want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

// QPARSE-005: RFC3339 按该时刻原样使用,上界不做"次日零点"换算。
//
// 带偏移的时间点已经是绝对时刻,"哪一天"的判断权在前端 —— 换算会引入
// 一个用户没有选择的额外一天。
func TestParseTimeBound_RFC3339(t *testing.T) {
	raw := "2026-09-19T08:30:00+08:00"
	want := time.Date(2026, 9, 19, 0, 30, 0, 0, time.UTC)

	for _, end := range []bool{false, true} {
		got, err := parseTimeBound(raw, end)
		if err != nil {
			t.Fatalf("end=%v 不应报错: %v", end, err)
		}
		if got == nil || !got.Equal(want) {
			t.Errorf("end=%v got %v, want %v(原样使用,不换算)", end, got, want)
		}
	}
}

// QPARSE-006: 无法识别的格式报错,由调用方转 400。
//
// 静默忽略非法值会让管理员看到未筛选的全量数据却以为筛选生效了。
func TestParseTimeBound_Invalid(t *testing.T) {
	for _, raw := range []string{"2026/09/19", "19-09-2026", "yesterday", "2026-13-45"} {
		if _, err := parseTimeBound(raw, false); err == nil {
			t.Errorf("parseTimeBound(%q) 应报错", raw)
		}
	}
}

// QPARSE-007: status / role / log status 的白名单校验。
func TestParseEnumQueries(t *testing.T) {
	// 空串 → 不筛选
	if v, err := parseUserStatusQuery(""); err != nil || v != nil {
		t.Errorf("空 status 应返回 nil,nil;got %v, %v", v, err)
	}
	if v, err := parseUserStatusQuery("active"); err != nil || v == nil || *v != 1 {
		t.Errorf("status=active 应映射为 1;got %v, %v", v, err)
	}
	if v, err := parseUserStatusQuery("disabled"); err != nil || v == nil || *v != 0 {
		t.Errorf("status=disabled 应映射为 0;got %v, %v", v, err)
	}
	if _, err := parseUserStatusQuery("banned"); err == nil {
		t.Error("status=banned 应报错,而不是静默忽略")
	}

	if r, err := parseUserRoleQuery("admin"); err != nil || r != "admin" {
		t.Errorf("role=admin: got %q, %v", r, err)
	}
	if _, err := parseUserRoleQuery("root"); err == nil {
		t.Error("role=root 应报错")
	}

	if s, err := parseLogStatusQuery("failed"); err != nil || s != "failed" {
		t.Errorf("log status=failed: got %q, %v", s, err)
	}
	if _, err := parseLogStatusQuery("error"); err == nil {
		t.Error("log status=error 应报错")
	}

	// 前后空白应被裁掉(dropdown 之外手工拼 URL 时常见)
	if v, err := parseUserStatusQuery("  active  "); err != nil || v == nil || *v != 1 {
		t.Errorf("带空白的 status 应被裁剪;got %v, %v", v, err)
	}
}
