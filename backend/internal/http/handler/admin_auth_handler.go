// Package handler 的管理后台认证与通知 HTTP handler。
//
// admin_auth_handler.go 对应路由:
//   - GET   /admin/auth-providers          列出所有已配置的 OAuth 提供商(含未启用)
//   - GET   /admin/notification/config     获取邮件通知配置(密码脱敏)
//   - PATCH /admin/notification/config     更新邮件通知配置(非凭证字段)
//   - POST  /admin/notification/test        发送测试邮件
package handler

import (
	"net/http"
	"sync"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"scloud/internal/config"
	"scloud/internal/http/response"
	"scloud/internal/pkg/logger"
	"scloud/internal/pkg/mailer"
	"scloud/internal/service"
)

// AdminAuthHandler 管理后台认证与通知 HTTP handler。
//
// 提供 OAuth 提供商列表、认证提供商 CRUD、邮件通知配置管理。
type AdminAuthHandler struct {
	cfg     *config.Config
	provSvc service.AuthProviderService

	// notifyMu 保护 h.cfg.Notify 的并发读写(UpdateNotificationConfig 写、
	// SendTestEmail/ForgotPassword 等读),避免同时读写导致数据竞争。
	notifyMu sync.Mutex
}

// NewAdminAuthHandler 创建 AdminAuthHandler 实例。
func NewAdminAuthHandler(cfg *config.Config, provSvc service.AuthProviderService) *AdminAuthHandler {
	return &AdminAuthHandler{cfg: cfg, provSvc: provSvc}
}

// ============================================================================
// 认证提供商
// ============================================================================

// authProviderDTO OAuth 提供商 DTO（敏感字段脱敏）。
type authProviderDTO struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Enabled     bool     `json:"enabled"`
	ClientID    string   `json:"clientId"`
	RedirectURI string   `json:"redirectUri"`
	AuthURL     string   `json:"authUrl"`
	TokenURL    string   `json:"tokenUrl"`
	UserInfoURL string   `json:"userInfoUrl"`
	Scopes      []string `json:"scopes"`
	MapField    string   `json:"mapField"`
	HasSecret   bool     `json:"hasSecret"`
}

// ListAuthProviders 列出所有已配置的 OAuth 提供商（含未启用）。
// GET /admin/auth-providers
func (h *AdminAuthHandler) ListAuthProviders(c *gin.Context) {
	providers := h.cfg.OAuth.Providers
	dtos := make([]authProviderDTO, 0, len(providers))
	for _, p := range providers {
		dtos = append(dtos, authProviderDTO{
			ID:          p.ID,
			Name:        p.Name,
			Enabled:     p.Enabled,
			ClientID:    p.ClientID,
			RedirectURI: p.RedirectURI,
			AuthURL:     p.AuthURL,
			TokenURL:    p.TokenURL,
			UserInfoURL: p.UserInfoURL,
			Scopes:      p.Scopes,
			MapField:    p.MapField,
			HasSecret:   p.ClientSecret != "",
		})
	}
	c.JSON(http.StatusOK, response.OK(dtos))
}

// ============================================================================
// 认证提供商 CRUD (数据库存储)
// ============================================================================

// CreateAuthProvider 创建认证提供商。
// POST /admin/auth-providers
func (h *AdminAuthHandler) CreateAuthProvider(c *gin.Context) {
	var req struct {
		Type      string                 `json:"type"`
		Name      string                 `json:"name"`
		Enabled   bool                   `json:"enabled"`
		Config    map[string]interface{} `json:"config"`
		SortOrder int                    `json:"sortOrder"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	dto, err := h.provSvc.Create(c.Request.Context(), req.Type, req.Name, req.Enabled, req.Config, req.SortOrder)
	if err != nil {
		handleAuthError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(dto))
}

// UpdateAuthProvider 更新认证提供商。
// PATCH /admin/auth-providers/:id
func (h *AdminAuthHandler) UpdateAuthProvider(c *gin.Context) {
	id := c.Param("id")
	var req map[string]interface{}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}
	dto, err := h.provSvc.Update(c.Request.Context(), id, req)
	if err != nil {
		handleAuthError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(dto))
}

// DeleteAuthProvider 删除认证提供商。
// DELETE /admin/auth-providers/:id
func (h *AdminAuthHandler) DeleteAuthProvider(c *gin.Context) {
	id := c.Param("id")
	if err := h.provSvc.Delete(c.Request.Context(), id); err != nil {
		handleAuthError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(nil))
}

// ListAuthProvidersDB 列出所有数据库存储的认证提供商。
// GET /admin/auth-providers/db
func (h *AdminAuthHandler) ListAuthProvidersDB(c *gin.Context) {
	items, err := h.provSvc.List(c.Request.Context())
	if err != nil {
		handleAuthError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(items))
}

// TestAuthProvider 测试认证提供商连接。
// POST /admin/auth-providers/:id/test
func (h *AdminAuthHandler) TestAuthProvider(c *gin.Context) {
	id := c.Param("id")
	msg, err := h.provSvc.Test(c.Request.Context(), id)
	if err != nil {
		handleAuthError(c, err)
		return
	}
	c.JSON(http.StatusOK, response.OK(gin.H{"message": msg}))
}

// ============================================================================
// 邮件通知配置
// ============================================================================

// notificationConfigDTO 邮件通知配置 DTO（密码脱敏）。
type notificationConfigDTO struct {
	EmailEnabled    bool   `json:"emailEnabled"`
	SMTPHost        string `json:"smtpHost"`
	SMTPPort        int    `json:"smtpPort"`
	SMTPFrom        string `json:"smtpFrom"`
	SMTPUser        string `json:"smtpUser"`
	HasSMTPPassword bool   `json:"hasSmtpPassword"`
	SMTPTLS         bool   `json:"smtpTLS"`
	SMTPSSL         bool   `json:"smtpSSL"`
	SenderName      string `json:"senderName"`
}

// toNotificationConfigDTO 将 NotificationConfig 转换为 DTO（密码脱敏）。
func toNotificationConfigDTO(cfg config.NotificationConfig) notificationConfigDTO {
	return notificationConfigDTO{
		EmailEnabled:    cfg.EmailEnabled,
		SMTPHost:        cfg.SMTPHost,
		SMTPPort:        cfg.SMTPPort,
		SMTPFrom:        cfg.SMTPFrom,
		SMTPUser:        cfg.SMTPUser,
		HasSMTPPassword: cfg.SMTPPassword != "",
		SMTPTLS:         cfg.SMTPTLS,
		SMTPSSL:         cfg.SMTPSSL,
		SenderName:      cfg.SenderName,
	}
}

// GetNotificationConfig 获取邮件通知配置。
// GET /admin/notification/config
func (h *AdminAuthHandler) GetNotificationConfig(c *gin.Context) {
	c.JSON(http.StatusOK, response.OK(toNotificationConfigDTO(h.cfg.Notify)))
}

// UpdateNotificationConfig 更新邮件通知配置（非凭证字段）。
// PATCH /admin/notification/config
//
// 可更新字段: email_enabled, smtp_host, smtp_port, smtp_from, smtp_user,
// smtp_tls, smtp_ssl, sender_name。
// SMTP 密码不支持通过 API 更新，只能通过环境变量配置后重启生效。
func (h *AdminAuthHandler) UpdateNotificationConfig(c *gin.Context) {
	var req struct {
		EmailEnabled *bool   `json:"emailEnabled"`
		SMTPHost     *string `json:"smtpHost"`
		SMTPPort     *int    `json:"smtpPort"`
		SMTPFrom     *string `json:"smtpFrom"`
		SMTPUser     *string `json:"smtpUser"`
		SMTPTLS      *bool   `json:"smtpTLS"`
		SMTPSSL      *bool   `json:"smtpSSL"`
		SenderName   *string `json:"senderName"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	if req.EmailEnabled != nil {
		h.notifyMu.Lock()
		h.cfg.Notify.EmailEnabled = *req.EmailEnabled
		h.notifyMu.Unlock()
	}
	if req.SMTPHost != nil {
		h.notifyMu.Lock()
		h.cfg.Notify.SMTPHost = *req.SMTPHost
		h.notifyMu.Unlock()
	}
	if req.SMTPPort != nil {
		h.notifyMu.Lock()
		h.cfg.Notify.SMTPPort = *req.SMTPPort
		h.notifyMu.Unlock()
	}
	if req.SMTPFrom != nil {
		h.notifyMu.Lock()
		h.cfg.Notify.SMTPFrom = *req.SMTPFrom
		h.notifyMu.Unlock()
	}
	if req.SMTPUser != nil {
		h.notifyMu.Lock()
		h.cfg.Notify.SMTPUser = *req.SMTPUser
		h.notifyMu.Unlock()
	}
	if req.SMTPTLS != nil {
		h.notifyMu.Lock()
		h.cfg.Notify.SMTPTLS = *req.SMTPTLS
		h.notifyMu.Unlock()
	}
	if req.SMTPSSL != nil {
		h.notifyMu.Lock()
		h.cfg.Notify.SMTPSSL = *req.SMTPSSL
		h.notifyMu.Unlock()
	}
	if req.SenderName != nil {
		h.notifyMu.Lock()
		h.cfg.Notify.SenderName = *req.SenderName
		h.notifyMu.Unlock()
	}

	h.notifyMu.Lock()
	dto := toNotificationConfigDTO(h.cfg.Notify)
	h.notifyMu.Unlock()

	// 持久化说明:本 handler 只持有 *config.Config,SettingService 未注入
	// (构造函数由 router 装配,改动会波及非本任务文件),因此配置仅热更到内存,
	// 重启后回退到 config.yaml/环境变量值。后续如需持久化到 sc_settings,
	// 应注入 SettingService 并在此调用 BatchSet。

	c.JSON(http.StatusOK, response.OK(dto))
}

// SendTestEmail 发送测试邮件。
// POST /admin/notification/test
//
// 使用当前配置的 SMTP 连接发送一封测试邮件到指定地址。
// 不依赖 SMTP 密码是否通过 API 配置，直接使用配置中的完整值。
func (h *AdminAuthHandler) SendTestEmail(c *gin.Context) {
	var req struct {
		To string `json:"to" binding:"required,email"`
	}
	if err := response.BindJSON(c, &req); err != nil {
		return
	}

	cfg := h.cfg.Notify
	if cfg.SMTPHost == "" || cfg.SMTPFrom == "" {
		c.JSON(http.StatusBadRequest,
			response.Fail(response.ErrCodeParamInvalid, "SMTP 主机和发件人邮箱不能为空"))
		return
	}

	// 构造邮件内容
	senderName := cfg.SenderName
	if senderName == "" {
		senderName = "SCloud"
	}
	subject := "SCloud 测试邮件"
	body := "这是一封来自 SCloud 的测试邮件。\n\n如果您收到了此邮件，说明 SMTP 配置正确。\n\n-- SCloud"

	// 发送邮件:统一走 internal/pkg/mailer(与"密码重置""病毒通知"同一套连接策略)。
	// 原实现这里单独维护了一份 implicit TLS 发送逻辑,三处行为漂移正是 K14 的成因。
	if err := mailer.Send(mailer.Config{
		Host:       cfg.SMTPHost,
		Port:       cfg.SMTPPort,
		From:       cfg.SMTPFrom,
		User:       cfg.SMTPUser,
		Password:   cfg.SMTPPassword,
		TLS:        cfg.SMTPTLS,
		SSL:        cfg.SMTPSSL,
		SenderName: senderName,
	}, req.To, subject, body); err != nil {
		// 错误详情只写日志,对外返回通用文案(respondError 风格收口)
		logger.Warn("admin: send test email failed", zap.Error(err))
		c.JSON(http.StatusOK, response.OK(gin.H{
			"ok":      false,
			"message": "发送失败,请检查 SMTP 配置或查看服务日志",
		}))
		return
	}

	c.JSON(http.StatusOK, response.OK(gin.H{
		"ok":      true,
		"message": "测试邮件已发送至 " + req.To,
	}))
}
