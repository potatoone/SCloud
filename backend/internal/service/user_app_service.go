// Package service 的用户自定义应用业务逻辑。
//
// 对应 API(挂载于 /user/apps,需 auth 中间件):
//   - GET    /user/apps        列表(按 sort_order)
//   - POST   /user/apps        新建
//   - PATCH  /user/apps/:id    修改
//   - DELETE /user/apps/:id    删除
//   - PUT    /user/apps/order  批量排序
//
// 安全规则:
//   - 所有操作按 userID 过滤,非 owner 返回 NotFound。
//   - url 校验为合法 http(s),禁止 javascript:/data: 等危险协议。
//   - Reorder 校验全部 ids 属当前用户。
package service

import (
	"context"
	"fmt"
	"net/url"
	"strings"

	"gorm.io/gorm"

	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/id"
	"scloud/internal/repository"
)

// CreateUserAppInput 创建用户应用的服务层输入。
type CreateUserAppInput struct {
	Name          string
	Icon          string
	URL           string
	EnableFileAPI bool
}

// UpdateUserAppInput 更新用户应用的服务层输入(非 nil 字段参与更新)。
type UpdateUserAppInput struct {
	Name          *string
	Icon          *string
	URL           *string
	EnableFileAPI *bool
}

// UserAppService 用户自定义应用业务服务。
type UserAppService struct {
	repo repository.UserAppRepository
}

// NewUserAppService 创建 UserAppService 实例。
func NewUserAppService(repo repository.UserAppRepository) *UserAppService {
	return &UserAppService{repo: repo}
}

// List 列出当前用户的全部应用(按 sort_order)。
func (s *UserAppService) List(ctx context.Context, userID int64) ([]*models.UserApp, error) {
	apps, err := s.repo.ListByUser(ctx, userID)
	if err != nil {
		return nil, response.ErrDatabaseError
	}
	return apps, nil
}

// Create 创建用户应用。
// 生成 ID(uapp_<snowflake>),追加到末尾(sort_order = 当前数量)。
func (s *UserAppService) Create(ctx context.Context, userID int64, input CreateUserAppInput) (*models.UserApp, error) {
	if err := validateAppURL(input.URL); err != nil {
		return nil, err
	}

	snowflakeID, err := id.Next()
	if err != nil {
		return nil, response.ErrDatabaseError
	}
	appID := fmt.Sprintf("uapp_%d", snowflakeID)

	// 计算 sort_order:追加到末尾
	apps, err := s.repo.ListByUser(ctx, userID)
	if err != nil {
		return nil, response.ErrDatabaseError
	}
	sortOrder := len(apps)

	app := &models.UserApp{
		ID:            appID,
		UserID:        userID,
		Name:          input.Name,
		Icon:          input.Icon,
		URL:           input.URL,
		EnableFileAPI: input.EnableFileAPI,
		SortOrder:     sortOrder,
	}
	if err := s.repo.Create(ctx, app); err != nil {
		return nil, response.ErrDatabaseError
	}
	return app, nil
}

// Update 更新用户应用(非 owner 返回 NotFound)。
func (s *UserAppService) Update(ctx context.Context, userID int64, id string, input UpdateUserAppInput) (*models.UserApp, error) {
	app, err := s.repo.GetByID(ctx, id)
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, response.ErrNotFound
		}
		return nil, response.ErrDatabaseError
	}
	if app.UserID != userID {
		return nil, response.ErrNotFound
	}

	if input.URL != nil {
		if err := validateAppURL(*input.URL); err != nil {
			return nil, err
		}
	}

	patch := repository.UserAppPatch{
		Name:          input.Name,
		Icon:          input.Icon,
		URL:           input.URL,
		EnableFileAPI: input.EnableFileAPI,
	}
	if err := s.repo.Update(ctx, id, patch); err != nil {
		if err == gorm.ErrRecordNotFound {
			return nil, response.ErrNotFound
		}
		return nil, response.ErrDatabaseError
	}

	// 返回更新后的实体
	updated, err := s.repo.GetByID(ctx, id)
	if err != nil {
		return nil, response.ErrDatabaseError
	}
	return updated, nil
}

// Delete 删除用户应用(非 owner 返回 NotFound)。
func (s *UserAppService) Delete(ctx context.Context, userID int64, id string) error {
	app, err := s.repo.GetByID(ctx, id)
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			return response.ErrNotFound
		}
		return response.ErrDatabaseError
	}
	if app.UserID != userID {
		return response.ErrNotFound
	}
	if err := s.repo.Delete(ctx, id); err != nil {
		if err == gorm.ErrRecordNotFound {
			return response.ErrNotFound
		}
		return response.ErrDatabaseError
	}
	return nil
}

// Reorder 批量排序(校验全部 ids 属当前用户,单事务批量更新)。
func (s *UserAppService) Reorder(ctx context.Context, userID int64, ids []string) error {
	if len(ids) == 0 {
		return nil
	}

	// 校验全部 ids 属当前用户
	existing, err := s.repo.ListByUser(ctx, userID)
	if err != nil {
		return response.ErrDatabaseError
	}
	existingIDs := make(map[string]bool, len(existing))
	for _, app := range existing {
		existingIDs[app.ID] = true
	}
	for _, id := range ids {
		if !existingIDs[id] {
			return response.ErrNotFound
		}
	}

	if err := s.repo.Reorder(ctx, userID, ids); err != nil {
		return response.ErrDatabaseError
	}
	return nil
}

// validateAppURL 校验 URL 为合法 http(s),禁止 javascript:/data: 等危险协议。
func validateAppURL(rawURL string) error {
	if rawURL == "" {
		return response.NewApiError(response.ErrCodeParamMissing, "url 不能为空")
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return response.NewApiError(response.ErrCodeParamInvalid, "url 格式错误")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return response.NewApiError(response.ErrCodeParamInvalid, "url 必须为 http 或 https 协议")
	}
	if parsed.Host == "" {
		return response.NewApiError(response.ErrCodeParamInvalid, "url 缺少主机名")
	}
	return nil
}
