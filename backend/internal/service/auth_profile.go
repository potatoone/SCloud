// Package service 的认证授权服务 —— 个人资料(昵称 / 头像)查询与更新。
//
// 从 auth_service.go 拆出(K30),内容与拆分前逐行一致。

package service

import (
	"context"
	"errors"
	"fmt"
	"go.uber.org/zap"
	"gorm.io/gorm"
	"net/url"
	"regexp"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	"strings"
	"unicode/utf8"
)

const maxNicknameRunes = 64

// maxAvatarURLLen 头像 URL 长度上限(与 sc_users.avatar 的 256 列宽一致)。
const maxAvatarURLLen = 256

// emailPattern 邮箱格式的基础校验(与 request 层 binding:email 同量级)。
// 仅做"形如 a@b.c"的结构检查:邮箱真实性只能靠发信验证,过严的正则会误杀合法地址。
var emailPattern = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)

// GetProfile 获取用户本体(不含组信息)。
// 个人资料接口只需要用户字段,不必为组信息多跑一次查询(组见 GetMe / GET /auth/me)。
func (s *AuthService) GetProfile(ctx context.Context, userID int64) (*models.User, error) {
	user, err := s.userRepo.FindByID(ctx, userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrUnauthorized
		}
		return nil, fmt.Errorf("auth: get profile failed: %w", err)
	}
	return user, nil
}

// ProfileUpdateInput 个人资料更新入参。
//
// 各字段为 nil 表示"本次不改动";指向空串表示"清空该字段"
// (昵称清空等价于未设置;邮箱/头像清空即置 NULL)。
type ProfileUpdateInput struct {
	Nickname *string
	Email    *string
	Avatar   *string
}

// UpdateProfile 更新当前用户的昵称 / 邮箱 / 头像。
//
// 校验与约束:
//   - 昵称按字符计数(中文不被误判超长),超限拒绝;清空则置 NULL;
//   - 邮箱做格式校验 + 唯一性预检(命中他人账号即拒绝,避免直接撞唯一索引报 500);
//     清空则置 NULL(邮箱列允许 NULL,UNIQUE 索引允许多个 NULL);
//   - 头像只接受 http/https 绝对 URL(CSP 与 <img> 渲染面,拒绝 javascript:/data:);
//   - 只更新这三列(仓储层 Select 限定列),不会覆盖 role/status/quota/used_bytes。
func (s *AuthService) UpdateProfile(ctx context.Context, userID int64, in ProfileUpdateInput) (*models.User, error) {
	user, err := s.userRepo.FindByID(ctx, userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, response.ErrUnauthorized
		}
		return nil, fmt.Errorf("auth: update profile find user failed: %w", err)
	}

	if in.Nickname != nil {
		nickname := strings.TrimSpace(*in.Nickname)
		if utf8.RuneCountInString(nickname) > maxNicknameRunes {
			return nil, response.NewApiError(response.ErrCodeParamInvalid,
				fmt.Sprintf("昵称不能超过 %d 个字符", maxNicknameRunes))
		}
		if nickname == "" {
			user.Nickname = nil
		} else {
			user.Nickname = &nickname
		}
	}

	if in.Email != nil {
		email := strings.TrimSpace(*in.Email)
		if email == "" {
			user.Email = nil
		} else {
			if len(email) > 128 || !emailPattern.MatchString(email) {
				return nil, response.NewApiError(response.ErrCodeParamInvalid, "邮箱格式不正确")
			}
			existing, ferr := s.userRepo.FindByEmail(ctx, email)
			if ferr != nil && !errors.Is(ferr, gorm.ErrRecordNotFound) {
				return nil, fmt.Errorf("auth: update profile check email failed: %w", ferr)
			}
			if existing != nil && existing.ID != user.ID {
				return nil, response.NewApiError(response.ErrCodeAlreadyExists, "邮箱已被其他账号使用")
			}
			user.Email = &email
		}
	}

	if in.Avatar != nil {
		avatar := strings.TrimSpace(*in.Avatar)
		if avatar == "" {
			user.Avatar = nil
		} else {
			if err := validateAvatarURL(avatar); err != nil {
				return nil, err
			}
			user.Avatar = &avatar
		}
	}

	if err := s.userRepo.Update(ctx, user); err != nil {
		// 并发兜底:两个请求同时改到同一邮箱时上面的预检可能都通过,
		// 由唯一索引拦下后映射为 409 语义(而不是 500)。
		if isDuplicateKeyErr(err) {
			return nil, response.NewApiError(response.ErrCodeAlreadyExists, "邮箱已被其他账号使用")
		}
		return nil, fmt.Errorf("auth: update profile failed: %w", err)
	}

	logger.Info("auth: profile updated", zap.Int64("user_id", user.ID))
	return user, nil
}

// validateAvatarURL 校验头像地址为 http/https 绝对 URL。
// 拒绝 javascript: / data: 等协议:该值会被前端直接放进 <img src>,
// 不应成为任意协议注入面。
func validateAvatarURL(raw string) error {
	if len(raw) > maxAvatarURLLen {
		return response.NewApiError(response.ErrCodeParamInvalid,
			fmt.Sprintf("头像地址不能超过 %d 个字符", maxAvatarURLLen))
	}
	u, err := url.Parse(raw)
	if err != nil {
		return response.NewApiError(response.ErrCodeParamInvalid, "头像地址格式错误")
	}
	scheme := strings.ToLower(u.Scheme)
	if (scheme != "http" && scheme != "https") || u.Host == "" {
		return response.NewApiError(response.ErrCodeParamInvalid, "头像地址必须是 http(s) 绝对 URL")
	}
	return nil
}

// passwordChangeLockScope 自助修改密码的失败锁定 scope。
// 与 login/unlock/apppass 共用同一策略(5 次 / 15 分钟),按用户维度计数:
