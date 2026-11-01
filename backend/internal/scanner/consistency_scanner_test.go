package scanner

import "testing"

// TestParseQuarantineObject_Accepts 隔离流程的真实产物必须被识别。
// 命名与写入方一致:tasks/tasks/virus_scan_task.go 的
// moveToQuarantine(.quarantine/<nodeID>) 与 quarantineRecordPath(.quarantine/<nodeID>.json)。
func TestParseQuarantineObject_Accepts(t *testing.T) {
	cases := []struct {
		path     string
		nodeID   int64
		isRecord bool
	}{
		{".quarantine/123", 123, false},
		{".quarantine/123.json", 123, true},
		{".quarantine/1", 1, false},
		{".quarantine/9007199254740991.json", 9007199254740991, true},
	}
	for _, c := range cases {
		id, isRecord, ok := parseQuarantineObject(c.path)
		if !ok {
			t.Errorf("%q: 应被识别为隔离产物", c.path)
			continue
		}
		if id != c.nodeID || isRecord != c.isRecord {
			t.Errorf("%q: got (%d, %v), want (%d, %v)", c.path, id, isRecord, c.nodeID, c.isRecord)
		}
	}
}

// TestParseQuarantineObject_Rejects 白名单之外的路径一律拒绝。
//
// 这是安全关键:gcQuarantineObjects 的动作是**删除**,而待判定路径来自
// st.List(存储后端列举结果)。任何放宽都可能变成"往 .quarantine/ 丢个文件
// 就能让扫描器去删别的东西",或被路径遍历直接利用。
func TestParseQuarantineObject_Rejects(t *testing.T) {
	cases := []string{
		// 前缀不对
		"blobs/ab/abcdef",
		".quarantineX/123",
		"quarantine/123",
		"",
		// 空名 / 只有后缀
		".quarantine/",
		".quarantine/.json",
		// 子目录与路径遍历
		".quarantine/sub/123",
		".quarantine/../../blobs/ab/abcdef",
		".quarantine/..%2fblobs",
		// 非纯数字
		".quarantine/abc",
		".quarantine/123.json.json",
		".quarantine/12a",
		".quarantine/-123",
		".quarantine/ 123",
		".quarantine/1.5",
		".quarantine/.hidden",
		// 非法 nodeID
		".quarantine/0",
		".quarantine/0.json",
	}
	for _, p := range cases {
		if _, _, ok := parseQuarantineObject(p); ok {
			t.Errorf("%q: 不应被识别为隔离产物(会被误删)", p)
		}
	}
}

// TestNewBlobGCScanner_QuarantineRetention 保留期的换算与兜底。
func TestNewBlobGCScanner_QuarantineRetention(t *testing.T) {
	// 显式传入
	s := NewBlobGCScanner(nil, nil, 0, false, []string{"local1"}, 7)
	if got := s.quarantineRetention.Hours(); got != 7*24 {
		t.Errorf("7 天: got %v, want %v", s.quarantineRetention, 7*24*1e9*1e-9)
	}

	// 向后兼容:不传保留期也必须有合理默认,而不是 0(0 会被 gcQuarantineObjects
	// 钳到 24h,但显式默认更可读)
	s = NewBlobGCScanner(nil, nil, 0, false, []string{"local1"})
	if s.quarantineRetention <= 0 {
		t.Errorf("未传保留期时应取默认值,当前 %v", s.quarantineRetention)
	}

	// 非法值(0 / 负数)不得产生 0 或负的保留期
	s = NewBlobGCScanner(nil, nil, 0, false, []string{"local1"}, 0)
	if s.quarantineRetention <= 0 {
		t.Errorf("保留期 0 应回落到默认,当前 %v", s.quarantineRetention)
	}
	s = NewBlobGCScanner(nil, nil, 0, false, []string{"local1"}, -5)
	if s.quarantineRetention <= 0 {
		t.Errorf("负保留期应回落到默认,当前 %v", s.quarantineRetention)
	}
}
