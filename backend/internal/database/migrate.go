// Package database 的迁移执行器。
//
// 迁移文件存于 migrations/ 目录,命名格式: NNNNNN_name.up.sql / NNNNNN_name.down.sql。
// 本文件通过 go:embed 将迁移文件嵌入二进制,运行时自动执行未应用的 up 迁移。
//
// 对 SQLite,自动翻译不兼容的 PostgreSQL 语法:
//   - TIMESTAMPTZ → TIMESTAMP
//   - JSONB       → TEXT
//   - NOW()       → CURRENT_TIMESTAMP
package database

import (
	"embed"
	"fmt"
	"io/fs"
	"regexp"
	"sort"
	"strings"

	"gorm.io/gorm"

	"scloud/internal/config"
)

// migrationsFS 嵌入 migrations/ 目录下的全部 SQL 迁移文件。
//
//go:embed migrations
var migrationsFS embed.FS

// migrationsDir 是嵌入 FS 中迁移文件所在的子目录。
const migrationsDir = "migrations"

// NewDB 根据 cfg.Driver 创建数据库连接。
// 支持 "postgres" 与 "sqlite" 两种驱动。
func NewDB(cfg config.DBConfig) (*gorm.DB, error) {
	switch cfg.Driver {
	case "postgres":
		return NewPostgres(cfg)
	case "sqlite":
		return NewSQLite(cfg)
	default:
		return nil, fmt.Errorf("database: 不支持的驱动 %q,仅支持 postgres 或 sqlite", cfg.Driver)
	}
}

// Migrate 执行未应用的数据库迁移。
//
// 从嵌入的 migrations/ 目录读取 *_up.sql 文件,按版本号排序后依次执行,
// 已应用的迁移通过 sc_migrations 表跳过。
//
// driver 决定是否对 SQL 做兼容性翻译("sqlite" 时翻译 PostgreSQL 专属语法)。
func Migrate(db *gorm.DB, driver string) error {
	// 1. 创建迁移追踪表
	if err := createMigrationsTable(db, driver); err != nil {
		return fmt.Errorf("database: 创建迁移追踪表失败: %w", err)
	}

	// 2. 读取已应用的迁移版本
	applied, err := getAppliedMigrations(db)
	if err != nil {
		return fmt.Errorf("database: 查询已应用迁移失败: %w", err)
	}

	// 3. 收集嵌入的 up 迁移文件
	entries, err := fs.ReadDir(migrationsFS, migrationsDir)
	if err != nil {
		return fmt.Errorf("database: 读取迁移目录失败: %w", err)
	}

	var upFiles []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".up.sql") {
			upFiles = append(upFiles, e.Name())
		}
	}
	sort.Strings(upFiles)

	// 4. 依次执行未应用的迁移
	for _, name := range upFiles {
		version := extractVersion(name)
		if _, ok := applied[version]; ok {
			continue // 已应用,跳过
		}

		raw, err := migrationsFS.ReadFile(migrationsDir + "/" + name)
		if err != nil {
			return fmt.Errorf("database: 读取迁移文件 %s 失败: %w", name, err)
		}

		sql := string(raw)
		if driver == "sqlite" {
			sql = translateForSQLite(sql)
		}

		if err := execMultiStmt(db, sql); err != nil {
			return fmt.Errorf("database: 执行迁移 %s 失败: %w", name, err)
		}

		if err := recordMigration(db, version); err != nil {
			return fmt.Errorf("database: 记录迁移 %s 失败: %w", version, err)
		}
	}

	// SQLite 无法通过 DROP INDEX 删除建表时的表级 UNIQUE 约束(见 000008),
	// 迁移完成后按需重建 sc_nodes 以对齐 PostgreSQL 的软删除/去重语义。
	if driver == "sqlite" {
		if err := relaxLegacySQLiteNodeConstraints(db); err != nil {
			return err
		}
	}

	return nil
}

// createMigrationsTable 创建迁移版本追踪表(如不存在)。
func createMigrationsTable(db *gorm.DB, driver string) error {
	var sql string
	if driver == "sqlite" {
		sql = `CREATE TABLE IF NOT EXISTS sc_migrations (
			version    TEXT PRIMARY KEY,
			applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
		);`
	} else {
		sql = `CREATE TABLE IF NOT EXISTS sc_migrations (
			version    VARCHAR(255) PRIMARY KEY,
			applied_at TIMESTAMPTZ DEFAULT NOW()
		);`
	}
	return db.Exec(sql).Error
}

// getAppliedMigrations 查询已应用的迁移版本集合。
func getAppliedMigrations(db *gorm.DB) (map[string]bool, error) {
	type migrationRow struct {
		Version string `gorm:"column:version"`
	}
	var rows []migrationRow
	if err := db.Table("sc_migrations").Select("version").Scan(&rows).Error; err != nil {
		return nil, err
	}
	applied := make(map[string]bool, len(rows))
	for _, r := range rows {
		applied[r.Version] = true
	}
	return applied, nil
}

// recordMigration 记录已应用的迁移版本。
func recordMigration(db *gorm.DB, version string) error {
	return db.Exec("INSERT INTO sc_migrations (version) VALUES (?)", version).Error
}

// extractVersion 从迁移文件名提取版本号。
// 例如 "000001_init.up.sql" → "000001"。
func extractVersion(filename string) string {
	idx := strings.Index(filename, "_")
	if idx <= 0 {
		return filename
	}
	return filename[:idx]
}

// translateForSQLite 将 PostgreSQL 专属语法翻译为 SQLite 兼容语法。
func translateForSQLite(sql string) string {
	sql = strings.ReplaceAll(sql, "TIMESTAMPTZ", "TIMESTAMP")
	sql = strings.ReplaceAll(sql, "JSONB", "TEXT")
	sql = strings.ReplaceAll(sql, "NOW()", "CURRENT_TIMESTAMP")
	// SQLite 不支持 ALTER TABLE ... ADD COLUMN IF NOT EXISTS
	sql = regexp.MustCompile(`(?i)ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS`).ReplaceAllString(sql, "ADD COLUMN")
	// SQLite 不支持 ALTER TABLE ... ALTER COLUMN ... TYPE ... USING
	sql = regexp.MustCompile(`(?is)ALTER\s+TABLE\s+\S+\s+ALTER\s+COLUMN\s+.*?(?:USING[^;]*)?;`).ReplaceAllString(sql, "-- skipped: ALTER COLUMN TYPE not supported in SQLite")
	// SQLite 不支持 PostgreSQL DO $$ ... $$ 块（PL/pgSQL 匿名代码块）
	// 用 [$] 匹配字面 $ 字符
	sql = regexp.MustCompile(`(?is)DO\s+[$][$].*?[$][$];`).ReplaceAllString(sql, "-- skipped: DO block not supported in SQLite")
	// SQLite 无操作符类概念:CREATE INDEX ... (col varchar_pattern_ops) 会报
	// 语法错误。这里剥离修饰符退化为普通索引 —— SQLite 的 LIKE 本身不区分大小写,
	// 语义与 PG 侧略有差异,但索引仍可用于前缀匹配,不影响功能。
	sql = regexp.MustCompile(`(?i)\s+(?:varchar|text|bpchar)_pattern_ops`).ReplaceAllString(sql, "")
	return sql
}

// execMultiStmt 将 SQL 按分号拆分为多条语句并逐条执行。
// 跳过空语句与纯注释语句。
// 每条语句在独立事务中执行,失败回滚该语句(已执行成功的语句不回滚,与逐条执行语义一致)。
// SQLite 下 ALTER TABLE ADD COLUMN 在列已存在时会报错,这里容错跳过。
func execMultiStmt(db *gorm.DB, sql string) error {
	statements := splitSQL(sql)
	for _, stmt := range statements {
		trimmed := strings.TrimSpace(stmt)
		if trimmed == "" {
			continue
		}
		err := db.Transaction(func(tx *gorm.DB) error {
			return tx.Exec(stmt).Error
		})
		if err == nil {
			continue
		}
		errLower := strings.ToLower(err.Error())
		stmtLower := strings.ToLower(trimmed)
		// SQLite: 列已存在时容错跳过
		if strings.Contains(stmtLower, "add column") &&
			(strings.Contains(errLower, "duplicate column") || strings.Contains(errLower, "already exists")) {
			continue
		}
		// SQLite: 删除与 UNIQUE/PRIMARY KEY 关联的自动索引会报错,容错跳过
		if strings.Contains(stmtLower, "drop index") &&
			(strings.Contains(errLower, "associated with unique") || strings.Contains(errLower, "associated with primary key")) {
			continue
		}
		return err
	}
	return nil
}

// MigrateDown 回滚指定数量的已应用迁移(执行 down 迁移)。
// n <= 0 表示回滚所有已应用迁移。
// 返回实际回滚的迁移数量。
func MigrateDown(db *gorm.DB, driver string, n int) (int, error) {
	if err := createMigrationsTable(db, driver); err != nil {
		return 0, fmt.Errorf("database: 创建迁移追踪表失败: %w", err)
	}

	applied, err := getAppliedMigrations(db)
	if err != nil {
		return 0, fmt.Errorf("database: 查询已应用迁移失败: %w", err)
	}

	// 收集嵌入的 down 迁移文件
	entries, err := fs.ReadDir(migrationsFS, migrationsDir)
	if err != nil {
		return 0, fmt.Errorf("database: 读取迁移目录失败: %w", err)
	}

	var downFiles []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".down.sql") {
			downFiles = append(downFiles, e.Name())
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(downFiles)))

	rolledBack := 0
	for _, name := range downFiles {
		version := extractVersion(name)
		if _, ok := applied[version]; !ok {
			continue // 未应用,跳过
		}
		if n > 0 && rolledBack >= n {
			break // 达到指定数量
		}

		raw, err := migrationsFS.ReadFile(migrationsDir + "/" + name)
		if err != nil {
			return rolledBack, fmt.Errorf("database: 读取迁移文件 %s 失败: %w", name, err)
		}

		sql := string(raw)
		if driver == "sqlite" {
			sql = translateForSQLite(sql)
		}

		if err := execMultiStmt(db, sql); err != nil {
			return rolledBack, fmt.Errorf("database: 执行回滚 %s 失败: %w", name, err)
		}

		// 删除迁移记录
		if err := db.Exec("DELETE FROM sc_migrations WHERE version = ?", version).Error; err != nil {
			return rolledBack, fmt.Errorf("database: 删除迁移记录 %s 失败: %w", version, err)
		}

		rolledBack++
	}

	return rolledBack, nil
}

// MigrateVersion 返回当前已应用的最新迁移版本号。
// 如果没有已应用的迁移,返回空字符串。
//
// driver 与 Migrate/MigrateDown 一致,决定建表 DDL 方言(如 "postgres" 使用
// TIMESTAMPTZ/ NOW(),"sqlite" 使用 TIMESTAMP/CURRENT_TIMESTAMP)。
func MigrateVersion(db *gorm.DB, driver string) (string, error) {
	if err := createMigrationsTable(db, driver); err != nil {
		return "", fmt.Errorf("database: 创建迁移追踪表失败: %w", err)
	}

	var version string
	err := db.Table("sc_migrations").Select("version").Order("version DESC").Limit(1).Scan(&version).Error
	if err != nil {
		return "", fmt.Errorf("database: 查询迁移版本失败: %w", err)
	}
	return version, nil
}

// VerifyMigrations 校验数据库已由主进程完成迁移,供独立进程(scanner/stats/indexer)
// 启动时自检:
//   - 数据库可连通(Ping);
//   - sc_migrations 表存在且至少应用过一个迁移;
//   - sc_settings 表存在(独立进程依赖它读取业务配置)。
//
// 任一不满足返回错误,调用方应明确提示"请先启动主进程(scloud)完成迁移"并终止。
func VerifyMigrations(db *gorm.DB) error {
	sqlDB, err := db.DB()
	if err != nil {
		return fmt.Errorf("获取数据库连接失败: %w", err)
	}
	if err := sqlDB.Ping(); err != nil {
		return fmt.Errorf("数据库不可达: %w", err)
	}

	if !db.Migrator().HasTable("sc_migrations") {
		return fmt.Errorf("未找到 sc_migrations 表,请先启动主进程(scloud)完成数据库迁移")
	}
	if !db.Migrator().HasTable("sc_settings") {
		return fmt.Errorf("未找到 sc_settings 表,请先启动主进程(scloud)完成数据库迁移")
	}

	var count int64
	if err := db.Table("sc_migrations").Count(&count).Error; err != nil {
		return fmt.Errorf("查询迁移状态失败: %w", err)
	}
	if count == 0 {
		return fmt.Errorf("数据库尚未应用任何迁移,请先启动主进程(scloud)完成数据库迁移")
	}
	return nil
}

// splitSQL 将 SQL 文本按分号拆分为多条语句,去除空白与纯注释块。
//
// 使用状态机逐字符扫描,正确处理:
//   - 单引号/双引号字符串字面量内的分号与转义(连续两个单引号表示字面单引号)
//   - PostgreSQL dollar-quoted 块($$ ... $$ 或 $tag$ ... $tag$)内的分号
//   - 行注释(--)与块注释(/* */)
func splitSQL(sql string) []string {
	var parts []string
	var current strings.Builder
	i, n := 0, len(sql)
	for i < n {
		c := sql[i]
		switch {
		case c == '\'' || c == '"':
			// 引号字符串字面量,整段保留;'' 或 "" 表示转义引号
			quote := c
			current.WriteByte(c)
			i++
			for i < n {
				current.WriteByte(sql[i])
				if sql[i] == quote {
					if i+1 < n && sql[i+1] == quote {
						current.WriteByte(sql[i+1])
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
		case c == '$':
			// dollar-quoted 块起始($$ 或 $tag$)
			if tag := dollarTagAt(sql, i); tag != "" {
				current.WriteString(tag)
				i += len(tag)
				// 读取到闭合 tag 为止,未闭合则剩余部分全部归属当前语句
				if idx := strings.Index(sql[i:], tag); idx >= 0 {
					current.WriteString(sql[i : i+idx+len(tag)])
					i += idx + len(tag)
				} else {
					current.WriteString(sql[i:])
					i = n
				}
			} else {
				current.WriteByte(c)
				i++
			}
		case c == '-' && i+1 < n && sql[i+1] == '-':
			// 行注释,保留至行尾(供 isCommentOnly 判断)
			for i < n && sql[i] != '\n' {
				current.WriteByte(sql[i])
				i++
			}
		case c == '/' && i+1 < n && sql[i+1] == '*':
			// 块注释,保留至 */
			for i < n && !(sql[i] == '*' && i+1 < n && sql[i+1] == '/') {
				current.WriteByte(sql[i])
				i++
			}
			if i < n {
				current.WriteString("*/")
				i += 2
			}
		case c == ';':
			// 仅在普通状态下按分号切分
			parts = append(parts, current.String())
			current.Reset()
			i++
		default:
			current.WriteByte(c)
			i++
		}
	}
	parts = append(parts, current.String())

	var result []string
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if isCommentOnly(part) {
			continue
		}
		result = append(result, part)
	}
	return result
}

// dollarTagAt 返回 sql 中从位置 i 起始的 dollar-quote 标签($$ 或 $tag$)。
// 不构成合法标签时返回空字符串。
func dollarTagAt(sql string, i int) string {
	if i >= len(sql) || sql[i] != '$' {
		return ""
	}
	if i+1 < len(sql) && sql[i+1] == '$' {
		return "$$"
	}
	j := i + 1
	for j < len(sql) {
		c := sql[j]
		if c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			j++
			continue
		}
		break
	}
	// 标签需以 $ 结尾且至少含一个标识符字符
	if j > i+1 && j < len(sql) && sql[j] == '$' {
		return sql[i : j+1]
	}
	return ""
}

// isCommentOnly 判断 SQL 片段是否仅包含注释与空行。
func isCommentOnly(s string) bool {
	for _, line := range strings.Split(s, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "--") {
			continue
		}
		return false
	}
	return true
}
