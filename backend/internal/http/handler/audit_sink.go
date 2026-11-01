package handler

import (
	"context"

	"scloud/internal/models"
)

// ============================================================================
// auditSink 审计日志写入口。
//
// 为什么用接口而不是直接拿 repository.SecurityLogRepository(K29):
// handler 需要的只是"能写一条安全日志",并不需要也不应该知道写库的具体实现 ——
// 直接持有仓储会让 handler 反向依赖数据层,违反 handler → service → repository。
//
// 按 conventions 的跨层依赖模式(消费方定义接口 + main.go 装配),接口定义在这里,
// 生产由 cmd/scloud/main.go 传入 repository.NewSecurityLogRepository(db);
// Go 的接口是隐式满足的,因此不需要再写一层适配器。
//
// 可为 nil:不注入即表示"本次部署不落审计",调用方统一按 nil 跳过,
// 不影响主流程(见 acl_handler / share_handler 的用法)。
// ============================================================================
type auditSink interface {
	Create(ctx context.Context, log *models.SecurityLog) error
}
