package tasks

import (
	"context"
	"fmt"

	"scloud/internal/pkg/logger"
	"scloud/internal/pkg/mailer"

	"go.uber.org/zap"
)

// 发送统一走 internal/pkg/mailer(与"测试邮件""密码重置"共用同一套连接策略)。
// 原实现这里有一份独立的 sendMailWithTimeout,只支持 STARTTLS 且配置结构里
// 没有 SSL 字段,按 465 部署时测试邮件能发、病毒通知必失败(K14)。

// =============================================================================
// 病毒扫描通知器:邮件通知实现
// =============================================================================

// virusScanEmailNotifier 通过邮件通知用户文件被检测到病毒。
//
// 依赖:
//   - userLookup:  通过 nodeID 查找节点所有者的邮箱
//   - notifyConfig: SMTP 配置
type virusScanEmailNotifier struct {
	userLookup   VirusScanUserLookup
	notifyConfig NotifyConfig
}

// VirusScanUserLookup 通过节点 ID 查找所有者邮箱的接口。
// 避免直接依赖 repository 包(防止循环导入)。
type VirusScanUserLookup interface {
	// LookupOwnerEmail 通过节点 ID 查找所有者的邮箱和用户名。
	LookupOwnerEmail(ctx context.Context, nodeID int64) (email string, username string, err error)
}

// NotifyConfig 邮件通知配置(从 config.NotificationConfig 映射)。
type NotifyConfig struct {
	EmailEnabled bool
	SMTPHost     string
	SMTPPort     int
	SMTPFrom     string
	SMTPUser     string
	SMTPPassword string
	SMTPTLS      bool
	// SMTPSSL 465 implicit TLS。此前该结构体没有这个字段,导致按 465 部署时
	// 测试邮件能发、病毒通知必失败(K14)。
	SMTPSSL    bool
	SenderName string
}

// NewVirusScanEmailNotifier 创建基于邮件的病毒扫描通知器。
func NewVirusScanEmailNotifier(userLookup VirusScanUserLookup, cfg NotifyConfig) *virusScanEmailNotifier {
	return &virusScanEmailNotifier{
		userLookup:   userLookup,
		notifyConfig: cfg,
	}
}

// NotifyVirusDetected 实现 VirusScanNotifier 接口。
// 查找文件所有者的邮箱,发送病毒检测通知邮件。
func (n *virusScanEmailNotifier) NotifyVirusDetected(ctx context.Context, nodeID int64, virusName string) error {
	if !n.notifyConfig.EmailEnabled {
		logger.Info("virus_scan: email notification disabled, skipping",
			zap.Int64("node_id", nodeID),
			zap.String("virus", virusName))
		return nil
	}

	// 查找所有者邮箱
	email, username, err := n.userLookup.LookupOwnerEmail(ctx, nodeID)
	if err != nil {
		return fmt.Errorf("lookup owner email for node %d: %w", nodeID, err)
	}
	if email == "" {
		logger.Info("virus_scan: owner has no email, cannot notify",
			zap.Int64("node_id", nodeID),
			zap.String("username", username))
		return nil
	}

	// 构建邮件内容
	senderName := n.notifyConfig.SenderName
	if senderName == "" {
		senderName = "SCloud 通知"
	}

	subject := "【SCloud 安全通知】检测到病毒文件"
	body := fmt.Sprintf(
		"您好 %s,\n\n"+
			"SCloud 安全扫描系统在您上传的文件中检测到病毒,该文件已被自动隔离。\n\n"+
			"文件节点 ID: %d\n"+
			"检测到的病毒: %s\n\n"+
			"请检查您的文件并确保上传安全的内容。如有疑问,请联系管理员。\n\n"+
			"— %s",
		username, nodeID, virusName, senderName,
	)

	// 发送邮件:统一走 internal/pkg/mailer,与"测试邮件""密码重置"同一套连接策略
	// (SSL → 465 implicit TLS;TLS → STARTTLS;都关 → 明文)。
	// 此前这里有一份独立的 sendMailWithTimeout,只支持 STARTTLS 且不带 SSL 字段,
	// 按 465 部署时必然失败。
	if err := mailer.Send(mailer.Config{
		Host:       n.notifyConfig.SMTPHost,
		Port:       n.notifyConfig.SMTPPort,
		From:       n.notifyConfig.SMTPFrom,
		User:       n.notifyConfig.SMTPUser,
		Password:   n.notifyConfig.SMTPPassword,
		TLS:        n.notifyConfig.SMTPTLS,
		SSL:        n.notifyConfig.SMTPSSL,
		SenderName: senderName,
	}, email, subject, body); err != nil {
		return fmt.Errorf("send virus notification email: %w", err)
	}

	logger.Info("virus_scan: notification email sent",
		zap.Int64("node_id", nodeID),
		zap.String("virus", virusName),
		zap.String("to", email))

	return nil
}
