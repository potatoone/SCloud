package path

import "testing"

// PATH-021 ~ : ValidateName 是全仓唯一的名称校验入口,必须同时挡住
// 路径分隔符、NUL 与控制字符 —— 后两类历史上在 Mkdir/Rename 上漏过:
//   - "a\u0000b" 直达 PostgreSQL(text 无法表示 \x00)→ HTTP 500;
//   - "a\rb"/"a\nb"/"a\tb" 被原样入库,Windows/NTFS 上无法落盘。
func TestValidateName(t *testing.T) {
	cases := []struct {
		desc string
		in   string
		want string // 空串表示非法
	}{
		// 合法
		{"普通文件名", "report.pdf", "report.pdf"},
		{"中文名", "季度报表.xlsx", "季度报表.xlsx"},
		{"含空格", "my file.txt", "my file.txt"},
		{"首尾空白被裁剪", "  a.txt  ", "a.txt"},
		{"单个点开头的文件名", ".gitignore", ".gitignore"},
		{"自研文档", "doc.swd", "doc.swd"},

		// 非法:空
		{"空串", "", ""},
		{"纯空白", "   ", ""},

		// 非法:路径分隔符
		{"正斜杠", "a/b", ""},
		{"反斜杠", `a\b`, ""},
		{"目录穿越", "..", ""},
		{"当前目录", ".", ""},

		// 非法:NUL(历史上导致 500)
		{"NUL 结尾", "ok.txt\x00.bin", ""},
		{"NUL 中间", "a\x00b", ""},
		{"NUL 开头", "\x00abc", ""},

		// 非法:控制字符(历史上被静默接受)
		{"回车", "a\rb", ""},
		{"换行", "a\nb", ""},
		{"制表符", "a\tb", ""},
		{"垂直制表符", "a\vb", ""},
		{"换页", "a\fb", ""},
		{"响铃", "a\ab", ""},
		{"退格", "a\bb", ""},
		{"DEL", "a\x7fb", ""},
		{"控制字符 U+0001", "a\x01b", ""},
		{"控制字符 U+001F", "a\x1fb", ""},
	}

	for _, c := range cases {
		t.Run(c.desc, func(t *testing.T) {
			got := ValidateName(c.in)
			if got != c.want {
				t.Errorf("ValidateName(%q) = %q, want %q", c.in, got, c.want)
			}
		})
	}
}

// PATH-0xx: 边界确认 —— 不做静默改写。
// 旧实现把 `\` 替换成 `/` 再取 Base,"he\shescape.txt" 被悄悄变成
// "shescape.txt",用户按原名找不到自己的文件。现在必须判非法而非改写。
func TestValidateName_NoSilentRewrite(t *testing.T) {
	if got := ValidateName(`he\shescape.txt`); got != "" {
		t.Errorf("ValidateName(%q) = %q, want 空串(判非法,不做静默改写)", `he\shescape.txt`, got)
	}
}
