// Package service 的认证授权服务 —— OAuth2 / OIDC 登录、绑定解绑与 Provider 适配器。

package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go.uber.org/zap"
	"gorm.io/gorm"
	"io"
	"net/http"
	"net/url"
	"scloud/internal/cache"
	"scloud/internal/config"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	usernameutil "scloud/internal/pkg/username"
	"strconv"
	"strings"
	"time"
)

// ExternalUserInfo 外部身份提供者(IdP)返回的用户信息。
// 统一结构,由标准 OAuth2/OIDC 适配器填充。
type ExternalUserInfo struct {
	ExternalID string // IdP 侧唯一 id(sub/email/username/phone)
	Username   string
	Nickname   string
	Email      string
	Mobile     string
	Avatar     string
}

// OAuthAdapter 三方身份提供者(IdP)适配接口。
// 标准 OAuth2/OIDC(GitHub/Google/GitLab 等)实现此接口,
// 差异只在前三步(授权链接、换 token、取用户信息),主流程统一。
type OAuthAdapter interface {
	// AuthorizeURL 构造授权链接,带 state 防 CSRF。
	AuthorizeURL(state string) string
	// ExchangeToken 用授权码换取用户 access_token。
	ExchangeToken(ctx context.Context, code string) (string, error)
	// FetchUserInfo 用用户 access_token 获取用户信息。
	FetchUserInfo(ctx context.Context, token string) (*ExternalUserInfo, error)
}

// externalIdentityTxRepo 是 ExternalIdentityRepository 的可选事务扩展能力:
// 在同一数据库事务内创建用户并绑定外部身份,避免"有用户无绑定"的中间态。
// 由 repository.externalIdentityRepository 实现;测试桩未实现时,
// 服务层回退为分步执行 + 失败补偿。
type externalIdentityTxRepo interface {
	CreateUserAndIdentity(ctx context.Context, user *models.User, ei *models.ExternalIdentity) error
}

// initOAuthAdapters 根据配置初始化已启用的 OAuth/OIDC provider。
func (s *AuthService) initOAuthAdapters() {
	for _, p := range s.cfg.OAuth.Providers {
		if !p.Enabled {
			continue
		}
		s.oauthAdapters[p.ID] = s.newOAuthAdapter(p)
	}
}

// newOAuthAdapter 创建标准 OAuth2/OIDC 适配器实例。
func (s *AuthService) newOAuthAdapter(p config.OAuthProvider) OAuthAdapter {
	return &standardOAuth{cfg: p, httpClient: s.httpClient}
}

// ============================================================================
// JWT — 签发与解析
// ============================================================================

// GetOAuthProviders 返回已启用的 OAuth provider 列表(前端渲染按钮)。
func (s *AuthService) GetOAuthProviders() []config.OAuthProvider {
	var result []config.OAuthProvider
	for _, p := range s.cfg.OAuth.Providers {
		if p.Enabled {
			result = append(result, p)
		}
	}
	return result
}

// GetOAuthAuthorizeURL 构造 OAuth 授权链接,生成 state 并存 Redis(5 分钟)。
//
// 同时返回 state 本身:handler 需要把它种进 HttpOnly 临时 cookie,
// 回调时逐字节比对。Redis 里只记录 state→provider(谁都能发起一次授权、
// 拿到一个合法 state),不与浏览器绑定时会留下登录 CSRF 面 ——
// 攻击者用自己的 IdP 账号完成授权后把回调 URL 诱导给受害者,
// 受害者的浏览器会把攻击者账号的 refresh cookie 写进自己的会话。
func (s *AuthService) GetOAuthAuthorizeURL(ctx context.Context, providerID string) (string, string, error) {
	provider, ok := s.oauthAdapters[providerID]
	if !ok {
		return "", "", response.NewApiError(response.ErrCodeParamInvalid, "未知的 OAuth provider: "+providerID)
	}

	// 生成 state
	state, err := generateRandomToken(16)
	if err != nil {
		return "", "", err
	}

	// 存 Redis(5 分钟防 CSRF)
	stateKey := cache.OAuthStateKey(state)
	if err := s.redis.Set(ctx, stateKey, providerID, 5*time.Minute); err != nil {
		return "", "", fmt.Errorf("auth: save oauth state failed: %w", err)
	}

	return provider.AuthorizeURL(state), state, nil
}

// HandleOAuthCallback 处理 OAuth 回调:校验 state → 换 token → 取用户信息 → 匹配/建用户 → 签发 JWT。
func (s *AuthService) HandleOAuthCallback(ctx context.Context, providerID, code, state string) (*LoginResult, error) {
	provider, ok := s.oauthAdapters[providerID]
	if !ok {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "未知的 OAuth provider: "+providerID)
	}

	// 校验 state
	stateKey := cache.OAuthStateKey(state)
	savedProvider, err := s.redis.Get(ctx, stateKey)
	if err != nil {
		if errors.Is(err, cache.ErrNil) {
			return nil, response.NewApiError(response.ErrCodeOAuthStateInvalid, "OAuth state 校验失败")
		}
		return nil, fmt.Errorf("auth: read oauth state failed: %w", err)
	}
	if savedProvider != providerID {
		return nil, response.NewApiError(response.ErrCodeOAuthStateInvalid, "OAuth state 与 provider 不匹配")
	}
	// 删除 state(一次性)
	_, _ = s.redis.Del(ctx, stateKey)

	// 换 token
	token, err := provider.ExchangeToken(ctx, code)
	if err != nil {
		logger.Warn("auth: oauth exchange token failed",
			zap.String("provider", providerID),
			zap.Error(err),
		)
		return nil, response.NewApiError(response.ErrCodeOAuthTokenExchange, "OAuth code 换 token 失败")
	}

	// 取用户信息
	extUser, err := provider.FetchUserInfo(ctx, token)
	if err != nil {
		logger.Warn("auth: oauth fetch user info failed",
			zap.String("provider", providerID),
			zap.Error(err),
		)
		return nil, response.NewApiError(response.ErrCodeOAuthUserInfoFailed, "OAuth 用户信息获取失败")
	}

	// 匹配/建用户
	user, err := s.matchOrCreateUser(ctx, providerID, extUser)
	if err != nil {
		return nil, err
	}

	// 签发 JWT + refresh
	return s.issueTokens(ctx, user, "", "")
}

// matchOrCreateUser 按 (provider, external_id) 匹配本地用户,未命中则按配置自动创建。
func (s *AuthService) matchOrCreateUser(ctx context.Context, providerID string, ext *ExternalUserInfo) (*models.User, error) {
	// 查找已绑定的外部身份
	ei, err := s.extIDRepo.FindByProviderAndExternalID(ctx, providerID, ext.ExternalID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fmt.Errorf("auth: find external identity failed: %w", err)
	}
	if ei != nil {
		// 命中 → 直接取本地用户
		user, err := s.userRepo.FindByID(ctx, ei.UserID)
		if err != nil {
			return nil, fmt.Errorf("auth: find bound user failed: %w", err)
		}
		if user.Status != 1 {
			return nil, response.ErrAccountDisabled
		}
		return user, nil
	}

	// 未命中 → 检查是否允许自动建
	if !s.cfg.OrgSync.AutoCreateUser {
		return nil, response.NewApiError(response.ErrCodeOAuthUserNotAllowed, "用户未注册且不允许自动创建")
	}

	// 自动建用户
	role := s.cfg.OrgSync.DefaultRole
	if role == "" {
		role = "user"
	}
	username := ext.Username
	if username == "" {
		username = providerID + "_" + ext.ExternalID
	}
	// 规范化(小写 + 去空白),与注册/建号保持一致,消除大小写变体错位(P0-5)。
	username = usernameutil.Normalize(username)

	// 统一用户名白名单校验(与注册一致)
	if !validateUsername(username) {
		return nil, response.NewApiError(response.ErrCodeParamInvalid,
			"OAuth 用户名不合法,只能包含字母、数字、下划线和连字符,长度 3-64,且不能使用保留名")
	}

	// 显式检查重名:返回 409 语义错误,而不是依赖 DB 唯一约束抛裸 500
	existing, err := s.userRepo.FindByUsername(ctx, username)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fmt.Errorf("auth: check username failed: %w", err)
	}
	if existing != nil {
		return nil, response.NewApiError(response.ErrCodeAlreadyExists,
			"该用户名已被占用,请联系管理员处理")
	}

	user := &models.User{
		Username: username,
		Password: "", // OAuth 用户无密码
		Status:   1,
		Role:     role,
	}
	if ext.Email != "" {
		user.Email = &ext.Email
	}
	if ext.Nickname != "" {
		user.Nickname = &ext.Nickname
	}
	if ext.Avatar != "" {
		user.Avatar = &ext.Avatar
	}
	if s.cfg.OrgSync.DefaultQuota > 0 {
		user.QuotaBytes = s.cfg.OrgSync.DefaultQuota
	}

	identity := &models.ExternalIdentity{
		Provider:   providerID,
		ExternalID: ext.ExternalID,
	}

	// 建号 + 绑定身份原子化,避免"有用户无绑定"的中间态:
	// 优先使用仓储的事务扩展能力,将两条写入纳入同一事务(任一失败整体回滚)。
	if txRepo, ok := s.extIDRepo.(externalIdentityTxRepo); ok {
		if err := txRepo.CreateUserAndIdentity(ctx, user, identity); err != nil {
			return nil, fmt.Errorf("auth: auto create user + bind identity failed: %w", err)
		}
	} else {
		// 回退路径(仓储不支持事务能力,如轻量测试桩):
		// 分步写入,绑定失败时补偿禁用刚创建的用户,保证不留下可用但无绑定的账号。
		if err := s.userRepo.Create(ctx, user); err != nil {
			return nil, fmt.Errorf("auth: auto create user failed: %w", err)
		}
		identity.UserID = user.ID
		if err := s.extIDRepo.Create(ctx, identity); err != nil {
			if derr := s.userRepo.UpdateStatus(ctx, user.ID, 0); derr != nil {
				logger.Warn("auth: disable orphan user after bind failure failed",
					zap.Int64("user_id", user.ID), zap.Error(derr))
			}
			return nil, fmt.Errorf("auth: bind external identity on auto create failed: %w", err)
		}
	}

	// 用户创建后副作用(个人空间等)
	if s.userSvc != nil {
		s.userSvc.OnUserCreated(ctx, username, user.ID)
	}

	logger.Info("auth: user auto-created via oauth",
		zap.Int64("user_id", user.ID),
		zap.String("provider", providerID),
		zap.String("external_id", ext.ExternalID),
	)

	return user, nil
}

// issueTokens 为已认证用户签发 access token + refresh session。
func (s *AuthService) issueTokens(ctx context.Context, user *models.User, ip, ua string) (*LoginResult, error) {
	accessToken, err := s.GenerateAccessToken(user.ID, user.Role)
	if err != nil {
		return nil, fmt.Errorf("auth: generate access token failed: %w", err)
	}

	refreshToken, err := s.createSession(ctx, user.ID, ip, ua)
	if err != nil {
		return nil, err
	}

	return &LoginResult{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		User:         user,
	}, nil
}

// ============================================================================
// OAuth 账号绑定
// ============================================================================

// oauthBindStateTTL 是账号绑定一次性 state 的有效期。
const oauthBindStateTTL = 10 * time.Minute

// GetOAuthBindAuthorizeURL 构造"账号绑定"专用的 OAuth 授权链接。
//
// 与登录流程不同,绑定的 state 必须与"发起绑定的当前用户"绑定:
// 生成一次性随机 state 存入 Redis,值为发起绑定的 userID,TTL 10 分钟,
// 回调完成绑定时校验并删除(一次性),防止 CSRF 把攻击者的第三方身份
// 悄悄绑到受害者账号。
func (s *AuthService) GetOAuthBindAuthorizeURL(ctx context.Context, userID int64, providerID string) (string, error) {
	provider, ok := s.oauthAdapters[providerID]
	if !ok {
		return "", response.NewApiError(response.ErrCodeParamInvalid, "未知的 OAuth provider: "+providerID)
	}
	if s.redis == nil {
		return "", fmt.Errorf("auth: redis unavailable for oauth bind state")
	}
	state, err := generateRandomToken(16)
	if err != nil {
		return "", err
	}
	if err := s.redis.Set(ctx, cache.OAuthBindStateKey(state), strconv.FormatInt(userID, 10), oauthBindStateTTL); err != nil {
		return "", fmt.Errorf("auth: save oauth bind state failed: %w", err)
	}
	return provider.AuthorizeURL(state), nil
}

// BindOAuthIdentity 已登录用户绑定第三方身份。
// 流程:校验并消费一次性 state → 换 token → 取用户信息 → 检查是否已绑定其他用户 → 创建绑定。
func (s *AuthService) BindOAuthIdentity(ctx context.Context, userID int64, providerID, code, state string) error {
	provider, ok := s.oauthAdapters[providerID]
	if !ok {
		return response.NewApiError(response.ErrCodeParamInvalid, "未知的 OAuth provider: "+providerID)
	}

	// CSRF 防护:必须携带发起绑定时签发的一次性 state,且 state 值须等于当前登录用户。
	if s.redis == nil {
		return fmt.Errorf("auth: redis unavailable for oauth bind state")
	}
	if state == "" {
		return response.NewApiError(response.ErrCodeOAuthStateInvalid, "缺少 OAuth state,请重新发起绑定")
	}
	stateKey := cache.OAuthBindStateKey(state)
	savedUserID, err := s.redis.Get(ctx, stateKey)
	if err != nil {
		if errors.Is(err, cache.ErrNil) {
			return response.NewApiError(response.ErrCodeOAuthStateInvalid, "OAuth state 校验失败或已过期")
		}
		return fmt.Errorf("auth: read oauth bind state failed: %w", err)
	}
	// 无论后续成败,先删除 state,确保一次性不可复用。
	_, _ = s.redis.Del(ctx, stateKey)
	if savedUserID != strconv.FormatInt(userID, 10) {
		return response.NewApiError(response.ErrCodeOAuthStateInvalid, "OAuth state 与当前登录用户不匹配")
	}

	// 换 token
	token, err := provider.ExchangeToken(ctx, code)
	if err != nil {
		return response.NewApiError(response.ErrCodeOAuthTokenExchange, "OAuth code 换 token 失败")
	}

	// 取用户信息
	extUser, err := provider.FetchUserInfo(ctx, token)
	if err != nil {
		return response.NewApiError(response.ErrCodeOAuthUserInfoFailed, "OAuth 用户信息获取失败")
	}

	// 检查该外部身份是否已绑定其他用户
	existing, err := s.extIDRepo.FindByProviderAndExternalID(ctx, providerID, extUser.ExternalID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return fmt.Errorf("auth: check external identity failed: %w", err)
	}
	if existing != nil && existing.UserID != userID {
		return response.NewApiError(response.ErrCodeOAuthIdentityBound, "该第三方身份已绑定其他用户")
	}
	if existing != nil && existing.UserID == userID {
		return response.NewApiError(response.ErrCodeAlreadyExists, "该第三方身份已绑定当前用户")
	}

	// 创建绑定
	identity := &models.ExternalIdentity{
		UserID:     userID,
		Provider:   providerID,
		ExternalID: extUser.ExternalID,
	}
	if err := s.extIDRepo.Create(ctx, identity); err != nil {
		return fmt.Errorf("auth: bind external identity failed: %w", err)
	}

	return nil
}

// UnbindOAuthIdentity 解绑第三方身份(校验归属)。
func (s *AuthService) UnbindOAuthIdentity(ctx context.Context, userID, identityID int64) error {
	ei, err := s.extIDRepo.FindByID(ctx, identityID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("auth: find external identity failed: %w", err)
	}
	if ei.UserID != userID {
		return response.ErrNoPermission
	}
	return s.extIDRepo.Delete(ctx, identityID)
}

// ListOAuthIdentities 列出用户已绑定的第三方身份。
func (s *AuthService) ListOAuthIdentities(ctx context.Context, userID int64) ([]*models.ExternalIdentity, error) {
	return s.extIDRepo.FindByUserID(ctx, userID)
}

// ============================================================================
// 忘记密码 / 重置密码
// ============================================================================

// standardOAuth 标准 OAuth2 Authorization Code 流程适配器。
// 适用于 GitHub / Google / 自建 OIDC 等。
type standardOAuth struct {
	cfg        config.OAuthProvider
	httpClient *http.Client
}

// AuthorizeURL 构造标准 OAuth2 授权链接。
func (p *standardOAuth) AuthorizeURL(state string) string {
	params := url.Values{}
	params.Set("client_id", p.cfg.ClientID)
	params.Set("redirect_uri", p.cfg.RedirectURI)
	params.Set("response_type", "code")
	if len(p.cfg.Scopes) > 0 {
		params.Set("scope", strings.Join(p.cfg.Scopes, " "))
	}
	params.Set("state", state)
	return p.cfg.AuthURL + "?" + params.Encode()
}

// ExchangeToken 用授权码换取 access_token(标准 OAuth2 token endpoint)。
func (p *standardOAuth) ExchangeToken(ctx context.Context, code string) (string, error) {
	payload := url.Values{}
	payload.Set("client_id", p.cfg.ClientID)
	payload.Set("client_secret", p.cfg.ClientSecret)
	payload.Set("code", code)
	payload.Set("grant_type", "authorization_code")
	payload.Set("redirect_uri", p.cfg.RedirectURI)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.cfg.TokenURL, strings.NewReader(payload.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := p.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("oauth: token exchange failed, status=%d, body=%s", resp.StatusCode, string(body))
	}

	var result struct {
		AccessToken string `json:"access_token"`
		TokenType   string `json:"token_type"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		return "", err
	}
	if result.AccessToken == "" {
		return "", fmt.Errorf("oauth: empty access_token in response")
	}
	return result.AccessToken, nil
}

// FetchUserInfo 用 access_token 请求 UserInfoURL 获取用户信息。
// 根据 MapField 映射 external_id。
func (p *standardOAuth) FetchUserInfo(ctx context.Context, token string) (*ExternalUserInfo, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.cfg.UserInfoURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")

	resp, err := p.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("oauth: fetch userinfo failed, status=%d, body=%s", resp.StatusCode, string(body))
	}

	var raw map[string]interface{}
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, err
	}

	ext := &ExternalUserInfo{}
	// 根据 MapField 提取 external_id
	switch p.cfg.MapField {
	case "email":
		ext.ExternalID = getString(raw, "email")
		ext.Email = ext.ExternalID
	case "username":
		ext.ExternalID = getString(raw, "username")
		ext.Username = ext.ExternalID
	case "phone":
		ext.ExternalID = getString(raw, "phone")
		ext.Mobile = ext.ExternalID
	default: // "sub" 或未设置
		ext.ExternalID = getString(raw, "sub")
	}
	// 填充其他字段(尽量从常见字段名提取)
	ext.Username = firstNonEmpty(ext.Username, getString(raw, "username"), getString(raw, "login"), getString(raw, "name"))
	ext.Nickname = getString(raw, "name")
	ext.Email = firstNonEmpty(ext.Email, getString(raw, "email"))
	ext.Avatar = getString(raw, "avatar_url")
	if ext.Avatar == "" {
		ext.Avatar = getString(raw, "picture")
	}

	if ext.ExternalID == "" {
		return nil, fmt.Errorf("oauth: cannot extract external_id from userinfo, mapField=%s", p.cfg.MapField)
	}
	return ext, nil
}

// ============================================================================
// 辅助函数
// ============================================================================
