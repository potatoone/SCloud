package database

import (
	"context"
	"database/sql"
	"fmt"
	"regexp"
	"strings"

	"gorm.io/gorm"
)

// relaxLegacySQLiteNodeConstraints 修复历史遗留的 SQLite 表级 UNIQUE 约束。
//
// 背景:
//   - 000001_init 在 sc_nodes 上以表级 UNIQUE (parent_id, name) /
//     UNIQUE (sha256, storage_id) 声明约束;
//   - 000008_node_soft_delete 试图用 DROP INDEX sqlite_autoindex_sc_nodes_* 删除,
//     但 SQLite 不允许删除与 UNIQUE 约束关联的自动索引,迁移器只能容错跳过;
//   - 结果 SQLite 下旧约束永久存在:软删除后同目录同名无法重建,同一内容
//     (相同 sha256+storage_id)也无法被多个节点共享(秒传/去重直接失败),
//     与 PostgreSQL 行为不一致。
//
// 处理:检测到 sc_nodes 建表 SQL 仍含这两个表级 UNIQUE 时,按 SQLite 官方推荐的
// 重建流程(建新表→拷数据→删旧表→改名→重建索引/触发器)移除旧约束。新表只保留
// 000008/000015 建立的「仅 deleted_at IS NULL 生效」的部分唯一索引。
//
// 该函数幂等:约束已移除时直接返回,可在每次 Migrate 结束时安全调用。
func relaxLegacySQLiteNodeConstraints(db *gorm.DB) error {
	var tableSQL string
	if err := db.Raw("SELECT sql FROM sqlite_master WHERE type='table' AND name='sc_nodes'").
		Scan(&tableSQL).Error; err != nil {
		return fmt.Errorf("database: 查询 sc_nodes 建表语句失败: %w", err)
	}
	if tableSQL == "" {
		return nil // 尚未创建(理论上不会发生,迁移已先执行)
	}

	// 匹配表级 UNIQUE 约束(PG/SQLite 原生建表 SQL 的原始写法,大小写/空白容错)。
	reParentName := regexp.MustCompile(`(?i),\s*UNIQUE\s*\(\s*parent_id\s*,\s*name\s*\)`)
	reShaStorage := regexp.MustCompile(`(?i),\s*UNIQUE\s*\(\s*sha256\s*,\s*storage_id\s*\)`)
	if !reParentName.MatchString(tableSQL) && !reShaStorage.MatchString(tableSQL) {
		return nil
	}

	sqlDB, err := db.DB()
	if err != nil {
		return fmt.Errorf("database: 获取底层连接失败: %w", err)
	}
	ctx := context.Background()
	conn, err := sqlDB.Conn(ctx)
	if err != nil {
		return fmt.Errorf("database: 获取 SQLite 连接失败: %w", err)
	}
	defer conn.Close()

	// foreign_keys 不能在事务内切换,必须在同一连接上先关闭。
	if _, err := conn.ExecContext(ctx, "PRAGMA foreign_keys = OFF"); err != nil {
		return fmt.Errorf("database: 关闭 SQLite 外键失败: %w", err)
	}
	defer func() {
		_, _ = conn.ExecContext(ctx, "PRAGMA foreign_keys = ON")
	}()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("database: 开启 SQLite 重建事务失败: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 1. 收集现有普通列名(按建表顺序)。
	cols, err := sqliteTableColumns(ctx, tx, "sc_nodes")
	if err != nil {
		return err
	}
	if len(cols) == 0 {
		return fmt.Errorf("database: sc_nodes 列信息为空")
	}

	// 2. 收集依赖 sc_nodes 的索引与触发器 SQL(删表会一并删除,改名后重建)。
	dependents, err := sqliteTableDependents(ctx, tx, "sc_nodes")
	if err != nil {
		return err
	}

	// 3. 构造新表建表 SQL(改名并剥离旧表级 UNIQUE)。
	const rebuildName = "sc_nodes__rebuild"
	reCreateHead := regexp.MustCompile(`(?i)^\s*CREATE\s+TABLE\s+(?:"?sc_nodes"?)\s*\(`)
	newSQL := tableSQL
	if !reCreateHead.MatchString(newSQL) {
		return fmt.Errorf("database: 无法解析 sc_nodes 建表语句")
	}
	newSQL = reCreateHead.ReplaceAllString(newSQL, "CREATE TABLE "+rebuildName+" (")
	newSQL = reParentName.ReplaceAllString(newSQL, "")
	newSQL = reShaStorage.ReplaceAllString(newSQL, "")

	if _, err := tx.ExecContext(ctx, "DROP TABLE IF EXISTS "+rebuildName); err != nil {
		return fmt.Errorf("database: 清理重建临时表失败: %w", err)
	}
	if _, err := tx.ExecContext(ctx, newSQL); err != nil {
		return fmt.Errorf("database: 创建 sc_nodes 重建表失败: %w", err)
	}

	// 4. 拷贝全部列数据。
	quoted := make([]string, len(cols))
	for i, c := range cols {
		quoted[i] = quoteSQLiteIdent(c)
	}
	colList := strings.Join(quoted, ", ")
	copySQL := fmt.Sprintf("INSERT INTO %s (%s) SELECT %s FROM sc_nodes", rebuildName, colList, colList)
	if _, err := tx.ExecContext(ctx, copySQL); err != nil {
		return fmt.Errorf("database: 拷贝 sc_nodes 数据失败: %w", err)
	}

	// 5. 替换旧表并重建索引/触发器。
	if _, err := tx.ExecContext(ctx, "DROP TABLE sc_nodes"); err != nil {
		return fmt.Errorf("database: 删除旧 sc_nodes 失败: %w", err)
	}
	if _, err := tx.ExecContext(ctx, "ALTER TABLE "+rebuildName+" RENAME TO sc_nodes"); err != nil {
		return fmt.Errorf("database: 重命名重建表失败: %w", err)
	}
	for _, depSQL := range dependents {
		if _, err := tx.ExecContext(ctx, depSQL); err != nil {
			return fmt.Errorf("database: 重建 sc_nodes 依赖对象失败: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("database: 提交 SQLite 重建事务失败: %w", err)
	}
	return nil
}

// sqliteTableColumns 返回表的普通列名列表(PRAGMA table_info 顺序)。
func sqliteTableColumns(ctx context.Context, tx *sql.Tx, table string) ([]string, error) {
	rows, err := tx.QueryContext(ctx, "PRAGMA table_info("+quoteSQLiteIdent(table)+")")
	if err != nil {
		return nil, fmt.Errorf("database: 查询 SQLite 列信息失败: %w", err)
	}
	defer rows.Close()
	var cols []string
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			return nil, fmt.Errorf("database: 扫描 SQLite 列信息失败: %w", err)
		}
		cols = append(cols, name)
	}
	return cols, rows.Err()
}

// sqliteTableDependents 返回指定表关联的索引/触发器建表 SQL(跳过自动索引)。
func sqliteTableDependents(ctx context.Context, tx *sql.Tx, table string) ([]string, error) {
	rows, err := tx.QueryContext(ctx,
		`SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL`, table)
	if err != nil {
		return nil, fmt.Errorf("database: 查询 SQLite 依赖对象失败: %w", err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, fmt.Errorf("database: 扫描 SQLite 依赖对象失败: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// quoteSQLiteIdent 用双引号包裹 SQLite 标识符(内部双引号转义)。
func quoteSQLiteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}
