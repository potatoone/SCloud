package repository

// 本文件收口"按驱动分支"的 SQL 表达式,避免同一段方言判断散落在各个 repo 里
// 各写一遍(迟早漂移:一处改成 PG 写法、另一处还是 SQLite 写法,而测试只跑
// 其中一种驱动,于是坏的那半边一直没人发现)。

const (
	driverPostgres = "postgres"
	driverSQLite   = "sqlite"
)

// dayGroupExpr 返回把 created_at 按"天"截断成 YYYY-MM-DD 的 SQL 表达式,
// 供 GROUP BY / SELECT 使用(两侧同一份表达式,保证分组键与输出列一致)。
//
// PostgreSQL 用 to_char,SQLite 用 strftime —— 两者都产出零填充的
// '2006-01-02' 文本,可直接被前端按字典序排序。
func dayGroupExpr(driver string) string {
	if driver == driverPostgres {
		return "to_char(created_at, 'YYYY-MM-DD')"
	}
	return "strftime('%Y-%m-%d', created_at)"
}
