package handler

import (
	"fmt"
	"strings"
	"time"
)

// 管理端列表筛选参数的公共解析。
//
// 为什么不各自在 handler 里内联解析:用户列表与安全日志都要"日期区间",
// 而日期区间的边界语义(左闭右开、纯日期如何换算)一旦两处写得不一样,
// 同一个日期在两个页面上会筛出不同结果,且不会报错。
//
// 关于时区:时间戳在库中按 UTC 存储。纯日期(2026-09-19)按 **UTC 日** 解释 ——
// 若按服务器本地时区解释,同一份数据在不同部署环境会筛出不同结果。
// 需要精确到本地日的调用方应传 RFC3339(带偏移),由前端把用户选的本地日期
// 换算成绝对时刻,这样"哪一天"的判断权留在用户侧。

// dateOnlyLayout 纯日期参数的格式。
const dateOnlyLayout = "2006-01-02"

// parseTimeBound 解析列表筛选里的时间边界参数。
//
// 接受两种写法:
//   - RFC3339 / RFC3339Nano(带时区偏移),按该时刻原样使用;
//   - 纯日期 YYYY-MM-DD,按 UTC 日零点解释。
//
// endBound=true 时表示这是区间的上界,纯日期会被换算成**次日零点** ——
// 上界按左闭右开比较(created_at < to),不换算的话用户选 2026-09-19
// 会漏掉这一天 00:00 之后产生的全部记录,而结果看起来只是"今天没数据"。
//
// 返回 (nil, nil) 表示参数为空、不施加该边界。解析失败返回 error,
// 由调用方以 400 响应:静默忽略非法筛选值会让管理员看到未筛选的结果,
// 却以为筛选生效了。
func parseTimeBound(raw string, endBound bool) (*time.Time, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}

	if t, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		return &t, nil
	}
	if t, err := time.Parse(dateOnlyLayout, raw); err == nil {
		if endBound {
			t = t.AddDate(0, 0, 1)
		}
		return &t, nil
	}

	if endBound {
		return nil, fmt.Errorf("结束时间格式无效,需为 YYYY-MM-DD 或 RFC3339")
	}
	return nil, fmt.Errorf("开始时间格式无效,需为 YYYY-MM-DD 或 RFC3339")
}

// parseUserStatusQuery 解析管理端用户列表的 status 参数。
//
// 前端沿用它已有的语义:active / disabled。返回 *int16 是因为 0 是有效值
// (禁用),零值无法表达"不筛选"。空串返回 (nil, nil)。
func parseUserStatusQuery(raw string) (*int16, error) {
	switch strings.TrimSpace(raw) {
	case "":
		return nil, nil
	case "active":
		v := int16(1)
		return &v, nil
	case "disabled":
		v := int16(0)
		return &v, nil
	default:
		return nil, fmt.Errorf("status 无效,需为 active 或 disabled")
	}
}

// parseUserRoleQuery 解析管理端用户列表的 role 参数。空串返回 ""。
func parseUserRoleQuery(raw string) (string, error) {
	switch r := strings.TrimSpace(raw); r {
	case "", "admin", "user":
		return r, nil
	default:
		return "", fmt.Errorf("role 无效,需为 admin 或 user")
	}
}

// parseLogStatusQuery 解析安全日志的 status 参数。空串返回 ""。
func parseLogStatusQuery(raw string) (string, error) {
	switch s := strings.TrimSpace(raw); s {
	case "", "success", "failed":
		return s, nil
	default:
		return "", fmt.Errorf("status 无效,需为 success 或 failed")
	}
}
