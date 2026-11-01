// Package service 的认证授权服务 —— 登录 / 注册 / 建号 / 退出 / 获取当前用户。

package service

import (
	"context"
	"errors"
	"fmt"
	"go.uber.org/zap"
	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
	"scloud/internal/cache"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/hotsetting"
	"scloud/internal/pkg/logger"
	usernameutil "scloud/internal/pkg/username"
	"time"
)

// LoginResult 登录/注册成功后返回的结果。
type LoginResult struct {
	AccessToken  string
	RefreshToken string
	User         *models.User
}

// checkAccountActive 校验账号当前是否可登录:已禁用或已冻结均拒绝。
// 冻结是软删除(可恢复),冻结后 FrozenAt 非 NULL,登录/刷新/鉴权全链路拦截。
func (s *AuthService) checkAccountActive(u *models.User) error {
	if u.FrozenAt != nil {
		return response.ErrAccountFrozen
	}
	if u.Status != 1 {
		return response.ErrAccountDisabled
	}
	return nil
}

// Login 密码登录。
//
// 流程:
//  1. 失败锁定检查(per-IP + per-username,失败 5 次锁定 15 分钟)。
//  2. FindByUsername 取用户,status 必须正常。
//  3. bcrypt.CompareHashAndPassword 校验。
//  4. 签发 access token(JWT,15 分钟)。
//  5. 创建 refresh session(Redis + DB,7 天 TTL)。
//  6. 返回 access token + refresh token(httpOnly cookie 由 handler 设置)。
func (s *AuthService) Login(ctx context.Context, username, password, ip, ua string) (*LoginResult, error) {
	// 单 IP 每小时尝试上限(可选):放在最前面,既统计到每一次尝试,
	// 又能在超限时省下后面的 bcrypt 与 DB 查询。
	if !s.allowLoginAttempt(ctx, username, ip, ua) {
		return nil, response.ErrTooManyRequests
	}

	// 敏感端点失败锁定:per-IP 防单源撞库(阈值放宽,见 maxAuthFailAttemptsIP),
	// per-username 防针对单账号爆破(阈值 5)。两者阈值不同是有意为之:
	// IP 是共享维度,低阈值会让 NAT 出口下的所有账号被"连坐"锁定。
	//
	// IP 维度**永不绕过**:它是共享维度,放行等于放弃对单源高速撞库的防护。
	if s.CheckAuthLockedWith(ctx, "login", "ip:"+ip, MaxAuthFailAttemptsIP) {
		s.recordLog(ctx, 0, username, "login", "", ip, ua, "blocked", "触发失败锁定限制(IP)")
		// 用 429(而非 400 + ErrCodeParamInvalid):账号锁定是频率限制的结果,
		// 客户端应据此退避重试;当成"参数填错了"会让客户端立刻重试,
		// 也会让调用方无法程序化区分"密码错"与"被锁定"。
		// 与分享密码防爆破(share_service.go)的口径保持一致。
		return nil, response.ErrTooManyRequests
	}

	// 账号维度锁定:默认一律拒绝;开启 unlock_on_correct_password 后走
	// "校验密码 + 节流"通道,让账号主人能用正确密码自解锁(见 allowLockedVerify)。
	userLockKey := loginUserLockKey(username)
	if accountLocked := s.CheckAuthLocked(ctx, "login", userLockKey); accountLocked {
		if !s.unlockOnCorrectPasswordEnabled() {
			s.recordLog(ctx, 0, username, "login", "", ip, ua, "blocked", "触发失败锁定限制(账号)")
			return nil, response.ErrTooManyRequests
		}
		// 开关开启:仍要挡住"借用锁定窗口无限次触发 bcrypt"的 CPU 放大 ——
		// 未开启时锁定期间根本不校验密码(零 bcrypt),开启后每次请求都可能
		// 走到 bcrypt。这里用一条带 TTL 的 NX 键把校验频率压到
		// "每账号每 IP 每 lockedVerifyInterval 一次"。
		if !s.allowLockedVerify(ctx, username, ip) {
			s.recordLog(ctx, 0, username, "login", "", ip, ua, "blocked", "锁定期间自解锁校验过于频繁")
			return nil, response.ErrTooManyRequests
		}
		// 放行到下面的密码校验:密码正确时末尾的 ClearAuthFailures 会清掉
		// 计数,即"自解锁";密码错误则照常累计(该次也会被记入失败计数)。
	}

	user, err := s.userRepo.FindByUsername(ctx, username)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			// R3#2: 用户不存在也执行一次常量时间伪 bcrypt 校验,使响应耗时与"密码错误"接近,
			// 避免攻击者通过时序差异枚举用户名。
			_ = bcrypt.CompareHashAndPassword([]byte(dummyBcryptHash), []byte(password))
			s.recordLoginFailure(ctx, username, ip)
			s.recordLog(ctx, 0, username, "login", "", ip, ua, "failed", "用户不存在")
			return nil, response.ErrInvalidCredentials
		}
		return nil, fmt.Errorf("auth: find user failed: %w", err)
	}

	// 检查账号状态(禁用 / 冻结均拒绝)
	if err := s.checkAccountActive(user); err != nil {
		s.recordLog(ctx, user.ID, username, "login", "", ip, ua, "failed", "账号已禁用或已冻结")
		return nil, err
	}

	// 校验密码(账户密码或应用密码)。
	//
	// 命中应用密码时**不再**签发"与账户密码等价"的完整会话:
	// 签发结果会被打上 authMethodAppPassword 标记(含只读位),由中间件
	// middleware.RequireRealUser / EnforceAppPasswordScope 施加最小权限
	// —— 管理面不可达、凭据不可自签发、只读应用密码在 REST 侧同样只可读。
	// 这样既保住"应用密码可访问 API"的既有能力,又不会让一个本该限域的
	// 长期凭证等价于账号口令。
	tokenOpts := AccessTokenOptions{AuthMethod: AuthMethodPassword}
	if err := comparePassword(user.Password, password); err != nil {
		uc, apErr := s.VerifyAppPassword(ctx, username, password)
		if apErr != nil {
			s.recordLoginFailure(ctx, username, ip)
			s.recordLog(ctx, user.ID, username, "login", "", ip, ua, "failed", "密码错误")
			return nil, response.ErrInvalidCredentials
		}
		tokenOpts.AuthMethod = AuthMethodAppPassword
		tokenOpts.ReadOnly = uc != nil && uc.ReadOnly
		if uc != nil {
			// 只把凭证 ID 固化进 token,限域内容由每个请求回查当前记录:
			// 撤销/过期/path_prefix 修改即时生效,不受 refresh 轮转影响。
			tokenOpts.AppPasswordID = uc.AppPasswordID
		}
		s.recordLog(ctx, user.ID, username, "login", "", ip, ua, "success", "应用密码登录")
	}

	// 登录成功,清除失败计数。
	// 账号维度直接清(本人登录成功即证明不是爆破);IP 维度只衰减不清零 ——
	// 清零会给"猜几次 + 自己登录一次"的喷洒打法免费续命(K7)。
	s.decayIPLoginFailures(ctx, ip)
	// 必须与失败计数写入侧同键(归一化),否则大小写不同的登录清不掉锁定。
	s.ClearAuthFailures(ctx, "login", userLockKey)

	// 签发 access token
	accessToken, err := s.GenerateAccessTokenWith(user.ID, user.Role, tokenOpts)
	if err != nil {
		return nil, fmt.Errorf("auth: generate access token failed: %w", err)
	}

	// 应用密码会话不参与 refresh 轮转(B1 取舍 ②-a):access token 到期后
	// 用应用密码重新认证即可。无需在 session 表加限域列,也不会出现
	// 「凭证已撤销,旧 refresh token 仍续期出不限域会话」的窗口。
	var refreshToken string
	if tokenOpts.AuthMethod != AuthMethodAppPassword {
		refreshToken, err = s.createSession(ctx, user.ID, ip, ua)
		if err != nil {
			// Redis 不可用或会话落库失败时降级:只发 access token(默认 15min),
			// 不阻断登录。若在这里返回 500,Redis 一抖动就会让所有用户无法登录 ——
			// 与 B9「可用性优先」的取舍一致;代价是本次登录没有 refresh token,
			// 到期后需要重新登录。
			logger.Warn("auth: create refresh session failed, degrade to access-token-only",
				zap.Int64("user_id", user.ID), zap.Error(err))
			refreshToken = ""
		}
	}

	// 更新最后登录时间
	now := time.Now()
	user.LastLogin = &now
	if err := s.userRepo.Update(ctx, user); err != nil {
		logger.Warn("auth: update last_login failed", zap.Error(err))
	}

	s.recordLog(ctx, user.ID, username, "login", "", ip, ua, "success", "登录成功")
	return &LoginResult{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		User:         user,
	}, nil
}

// registerEnabled 计算注册门禁的当前有效值。
//
// 取值优先级:热更 KV(sc_settings.USER_REGISTRATION)> config.Auth.EnableRegister。
// settings 为 nil(未注入)时退化为纯 config 行为,便于单测与独立进程复用。
func (s *AuthService) registerEnabled() bool {
	if s.settings == nil {
		return s.cfg.Auth.EnableRegister
	}
	return s.settings.GetBool(hotsetting.KeyUserRegistration, s.cfg.Auth.EnableRegister)
}

// SetSettingReader 注入热更设置读取器(由 main.go 用 settingService 注入)。
func (s *AuthService) SetSettingReader(r hotsetting.Reader) {
	s.settings = r
}

// Register 用户注册。
//
// 流程:
//  1. 注册开关控制(默认 false;运行期以 sc_settings.USER_REGISTRATION 为准)。
//  2. 校验用户名唯一、密码强度。
//  3. bcrypt 哈希密码,创建用户(角色固定 user)。
//  4. 签发 JWT + refresh(同密码登录后流程)。
//
// 注意:注册不产生管理员——初始管理员只能经 SCLOUD_BOOTSTRAP_PASSWORD 启动引导
// 或 `scloud create-admin` 显式创建,避免"公开注册先到先得 admin"。
func (s *AuthService) Register(ctx context.Context, username, password, email, ip, ua string) (*LoginResult, error) {
	// 用户名规范化为小写(去空白),作为系统唯一标识的规范形态,消除大小写变体
	// 导致的个人空间错位(P0-5)。后续校验/重名检查/落库均基于规范形态。
	username = usernameutil.Normalize(username)

	// 检查注册开关:优先读热更 KV(后台开关),回退到 config(首次安装的初值)。
	//
	// 二者一致时行为不变:setting_service 在首次建库时会用 config.Auth
	// .EnableRegister 作为 USER_REGISTRATION 的 default 种子。差别只在于运营者
	// 之后在管理后台拨动开关时,这里能立即生效。
	if !s.registerEnabled() {
		return nil, response.NewApiError(response.ErrCodeNoPermission, "注册功能已禁用")
	}

	// 校验用户名格式与保留名
	if !validateUsername(username) {
		return nil, response.NewApiError(response.ErrCodeParamInvalid,
			"用户名只能包含字母、数字、下划线和连字符,长度 3-64,且不能使用保留名")
	}

	// 校验密码强度
	if !validatePasswordStrength(password) {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "密码强度不足,需至少 8 位且包含大写字母、小写字母和数字")
	}

	// 检查用户名唯一
	existing, err := s.userRepo.FindByUsername(ctx, username)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fmt.Errorf("auth: check username failed: %w", err)
	}
	if existing != nil {
		return nil, response.ErrAlreadyExists
	}

	// 检查邮箱唯一
	if email != "" {
		existingByEmail, err := s.userRepo.FindByEmail(ctx, email)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, fmt.Errorf("auth: check email failed: %w", err)
		}
		if existingByEmail != nil {
			return nil, response.NewApiError(response.ErrCodeAlreadyExists, "邮箱已被注册")
		}
	}

	// 哈希密码
	hashed, err := hashPassword(password)
	if err != nil {
		return nil, err
	}

	// 创建用户(角色固定 user;管理员由启动引导或 `scloud create-admin` 显式创建)
	//
	// QuotaBytes 取 auth.default_user_quota:自助注册是一个低门槛入口,必须带上
	// 默认配额,否则新账户等价于"不限量",可写满整个存储并拖垮其他用户。
	user := &models.User{
		Username:   username,
		Email:      &email,
		Password:   hashed,
		Status:     1,
		Role:       "user",
		QuotaBytes: s.cfg.Auth.DefaultUserQuota,
	}
	if err := s.userRepo.Create(ctx, user); err != nil {
		return nil, fmt.Errorf("auth: create user failed: %w", err)
	}

	// 用户创建后副作用(个人空间等)
	if s.userSvc != nil {
		s.userSvc.OnUserCreated(ctx, username, user.ID)
	}

	// 签发 access token
	accessToken, err := s.GenerateAccessToken(user.ID, user.Role)
	if err != nil {
		return nil, fmt.Errorf("auth: generate access token failed: %w", err)
	}

	// 创建 refresh session
	refreshToken, err := s.createSession(ctx, user.ID, ip, ua)
	if err != nil {
		return nil, err
	}

	logger.Info("auth: user registered",
		zap.Int64("user_id", user.ID),
		zap.String("username", username),
		zap.String("role", user.Role),
	)

	return &LoginResult{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		User:         user,
	}, nil
}

// CreateAdmin 直接创建管理员账户(不受 EnableRegister 限制)。
// 供启动时 bootstrap 使用,跳过注册开关和密码强度校验。
// 若用户名已存在则返回 ErrAlreadyExists。
func (s *AuthService) CreateAdmin(ctx context.Context, username, password, email string) (*models.User, error) {
	// 用户名规范化为小写(去空白),与 Register/OAuth/Admin 建号保持一致(P0-5)。
	username = usernameutil.Normalize(username)

	// 检查用户名唯一
	existing, err := s.userRepo.FindByUsername(ctx, username)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, fmt.Errorf("auth: check username failed: %w", err)
	}
	if existing != nil {
		return nil, response.ErrAlreadyExists
	}

	// 哈希密码
	hashed, err := hashPassword(password)
	if err != nil {
		return nil, err
	}

	// 创建管理员
	user := &models.User{
		Username: username,
		Password: hashed,
		Status:   1,
		Role:     "admin",
	}
	if email != "" {
		user.Email = &email
	}
	if err := s.userRepo.Create(ctx, user); err != nil {
		return nil, fmt.Errorf("auth: create admin failed: %w", err)
	}

	// 用户创建后副作用(个人空间等)
	if s.userSvc != nil {
		s.userSvc.OnUserCreated(ctx, username, user.ID)
	}

	logger.Info("auth: admin user created",
		zap.Int64("user_id", user.ID),
		zap.String("username", username))

	return user, nil
}

// issueAccessToken 为已校验的会话签发 access token,沿用给定 refresh token。
func (s *AuthService) issueAccessToken(user *models.User, refreshToken string) (*LoginResult, error) {
	accessToken, err := s.GenerateAccessToken(user.ID, user.Role)
	if err != nil {
		return nil, fmt.Errorf("auth: generate access token failed: %w", err)
	}
	return &LoginResult{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		User:         user,
	}, nil
}

// Logout 退出登录:删除当前 refresh session(Redis + DB),吊销该会话关联的媒体票据,
// 并**按 jti 吊销本次使用的 access token**。
//
// 范围:只销毁"当前会话",不做用户级全局吊销 —— 全局拉黑会让同一用户的其它会话
// (包括刚刚重新登录拿到的 token)在 AccessTTL 内全部失效,不符合"登出当前设备"的
// 直觉。真正的"全局吊销"(改密 / 禁用账号)由 revokeOtherSessions / 冻结逻辑负责,
// 那里仍调用 RevokeUserAccessTokens。
//
// accessToken 为本次请求所用的 access token(可为空):传入时按 jti 精确拉黑,
// 使登出后该 token 立即失效,而不必等它自然过期(最长 AccessTTL)。
// 这是"登出即下线"的必要一环 —— 只删 refresh session 时,旧 access token 在
// 剩余有效期内仍可调用任意 API。
func (s *AuthService) Logout(ctx context.Context, refreshToken, accessToken string) error {
	// 先取会话中的 userID,仅用于吊销该会话关联的媒体票据
	var data sessionData
	if s.redis != nil {
		if err := s.redis.GetJSON(ctx, cache.SessionKey(refreshToken), &data); err == nil {
			// 仅当取得到会话凭证时才吊销(自动忽略 Redis 读取错误,避免阻断登出)
			_ = s.RevokeAllUserMediaTickets(ctx, data.UserID)
		}
	}
	// 吊销本次的 access token(幂等:无效/过期 token 直接忽略)
	if err := s.RevokeAccessToken(ctx, accessToken); err != nil {
		logger.Warn("auth: revoke access token on logout failed", zap.Error(err))
	}
	return s.deleteSession(ctx, refreshToken)
}

// GetMe 获取当前用户信息(含组)。
func (s *AuthService) GetMe(ctx context.Context, userID int64) (*models.User, []*models.Group, error) {
	user, err := s.userRepo.FindByID(ctx, userID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, nil, response.ErrUnauthorized
		}
		return nil, nil, fmt.Errorf("auth: find user failed: %w", err)
	}

	groups, err := s.groupRepo.FindGroupsByUserID(ctx, userID)
	if err != nil {
		return nil, nil, fmt.Errorf("auth: find groups failed: %w", err)
	}

	return user, groups, nil
}

// ============================================================================
// 个人资料与登录密码自助修改
// ============================================================================
