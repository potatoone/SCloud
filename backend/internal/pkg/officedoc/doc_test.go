package officedoc

import "testing"

// DOC-001: 扩展名归一化的三种写法必须等价。
//
// 这是 docs/testing/collab.md:54 记录过的真实缺陷的回归网:isCollabExt 曾未
// 归一化前导点,path.Ext 返回 ".swd" 而白名单按 "swd" 比较 → 三种格式的协作
// 票据永远签不出来,前端静默回退单机且无任何错误日志。现在 /files/binary 的
// 覆写准入复用同一份实现,同样的坑必须被锁死。
func TestNormalizeExt_LeadingDot(t *testing.T) {
	cases := []struct{ in, want string }{
		{"swd", "swd"},
		{".swd", "swd"},
		{"SWD", "swd"},
		{"SwD", "swd"},
		{".SwD", "swd"},
		{"", ""},
		{".", ""},
	}
	for _, c := range cases {
		if got := NormalizeExt(c.in); got != c.want {
			t.Errorf("NormalizeExt(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// DOC-002: 自研文档格式判定 —— 带点/不带点、大小写混写全部命中。
func TestIsOfficeExt_Accepted(t *testing.T) {
	for _, ext := range []string{"swd", "sxl", "spt"} {
		for _, variant := range []string{
			ext,                // 不带点小写
			"." + ext,          // 带点小写(path.Ext 的落库形态)
			toUpper(ext),       // 不带点大写
			"." + toUpper(ext), // 带点大写
			toTitle(ext),       // 首字母大写混写
			"." + toTitle(ext),
		} {
			if !IsOfficeExt(variant) {
				t.Errorf("IsOfficeExt(%q) = false, want true", variant)
			}
		}
	}
}

// toUpper 整体大写;toTitle 首字母大写(仅用于构造测试变体)。
func toUpper(s string) string {
	b := []byte(s)
	const delta = 'a' - 'A'
	for i := range b {
		if b[i] >= 'a' && b[i] <= 'z' {
			b[i] -= delta
		}
	}
	return string(b)
}

func toTitle(s string) string {
	if s == "" {
		return s
	}
	b := []byte(s)
	if b[0] >= 'a' && b[0] <= 'z' {
		const delta = 'a' - 'A'
		b[0] -= delta
	}
	return string(b)
}

// DOC-003: 非自研文档格式一律拒绝 —— 这是 /files/binary 覆写准入的核心断言。
//
// 历史上该端点缺此校验,于是有写权限即可把任意 .txt/.pdf/.zip 覆盖成任意字节
// (实测 .txt 21→37 字节、200、内容被替换)。
func TestIsOfficeExt_Rejected(t *testing.T) {
	for _, ext := range []string{
		"txt", ".txt", "pdf", ".pdf", "zip", ".zip",
		"md", "json", "png", "mp4", "docx", "xlsx", "pptx",
		"", ".",
	} {
		if IsOfficeExt(ext) {
			t.Errorf("IsOfficeExt(%q) = true, want false", ext)
		}
	}
}

// DOC-004: 不变式 —— Exts() 返回的集合与 IsOfficeExt 的实际判定恒等。
//
// 锁的是"两处口径一致"而非"今天的名单":将来有人往任一侧加/减一种格式而
// 不同步另一侧,或把这里改成配置驱动而漏掉某个消费方,这条会立刻变红。
func TestExts_MatchesIsOfficeExt(t *testing.T) {
	for _, ext := range Exts() {
		if !IsOfficeExt(ext) {
			t.Errorf("Exts() 含 %q,但 IsOfficeExt(%q) = false —— 口径已分叉", ext, ext)
		}
	}
	if len(Exts()) == 0 {
		t.Fatal("Exts() 不应为空")
	}
	// 反向:IsOfficeExt 接受但 Exts() 未声明的,同样属于分叉。
	known := map[string]bool{}
	for _, e := range Exts() {
		known[NormalizeExt(e)] = true
	}
	for _, probe := range []string{"swd", "sxl", "spt", "docx", "txt", "pdf", "zip", "md"} {
		if IsOfficeExt(probe) != known[probe] {
			t.Errorf("IsOfficeExt(%q) 与 Exts() 声明不一致(IsOfficeExt=%v, declared=%v)",
				probe, IsOfficeExt(probe), known[probe])
		}
	}
}
