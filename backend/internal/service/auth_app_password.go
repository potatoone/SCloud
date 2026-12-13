// Package service 的认证授权服务 —— WebDAV 应用密码(签发 / 校验缓存 / 吊销)。

package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"go.uber.org/zap"
	"gorm.io/gorm"
	"scloud/internal/cache"
	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/logger"
	pkgpath "scloud/internal/pkg/path"
	usernameutil "scloud/internal/pkg/username"
	"strconv"
	"strings"
	"time"
)

// AppPasswordResult 创建应用密码的结果。
type AppPasswordResult struct {
	ID        int64
	Name      string
	Password  string // 明文密码,仅创建时返回一次
	CreatedAt time.Time
}

// CreateAppPassword 为用户创建 WebDAV 应用密码。
// 明文密码仅返回一次,DB 中存 bcrypt 哈希。
func (s *AuthService) CreateAppPassword(ctx context.Context, userID int64, name string) (*AppPasswordResult, error) {
	return s.CreateAppPasswordWith(ctx, userID, name, AppPasswordOptions{})
}

// AppPasswordOptions 创建应用密码时的限域属性(最小权限)。
//
// 应用密码常被配进第三方客户端(挂载盘、同步工具),一旦泄露就是"长期有效的
// 账号凭据"。只读位与作用域能把爆炸半径限制在"只读某个目录",因此必须可由
// 创建方指定 —— 此前 sc_app_passwords 已有这些列、WebDAV 侧也已实现拦截,
// 唯独创建接口只接受 name,导致整条链路是死代码。
type AppPasswordOptions struct {
	// ReadOnly 只读:WebDAV 写方法被拒,REST 侧非安全方法同样被拒
	// (见 middleware.EnforceAppPasswordScope)。
	ReadOnly bool
	// Scope 作用范围,当前支持 "all"(默认) 与 "read"。
	Scope string
	// PathPrefix 受限路径前缀;由认证中间件写入 context,PermissionService
	// 在四个入口统一强制(REST / WebDAV / 列表 / 打包共用同一判定)。
	PathPrefix string
	// ExpiresAt 过期时间;nil 表示长期有效。
	ExpiresAt *time.Time
}

// appPasswordActive 判断应用密码在 now 时刻是否仍然有效。
//
// 历史数据可能带早于当前时间的 expires_at(旧版本允许创建过去时间),这类凭证
// 必须一律拒绝,不能因为缓存命中或 bcrypt 匹配就放行。
func appPasswordActive(ap *models.AppPassword, now time.Time) bool {
	return ap != nil && (ap.ExpiresAt == nil || ap.ExpiresAt.After(now))
}

// ResolveAppPasswordScope 按 ID 回查应用密码当前的限域信息。
//
// 每请求一次主键查询,换取「撤销 / 过期 / path_prefix 修改」即时生效:
// 若把限域快照直接写进 JWT claims,refresh 之后最长一个 refresh_ttl 内旧前缀
// 仍会生效,对长期凭证不可接受。成本远低于 bcrypt,且与 VerifyAppPassword 的
// 缓存命中回查同源。
//
// 返回 ok=false 表示凭证不存在、不属于该用户或已过期,调用方必须拒绝请求。
func (s *AuthService) ResolveAppPasswordScope(ctx context.Context, apID, userID int64) (string, bool) {
	if apID <= 0 || userID <= 0 || s.appPassRepo == nil {
		return "", false
	}
	ap, err := s.appPassRepo.FindByID(ctx, apID)
	if err != nil || ap == nil || ap.UserID != userID || !appPasswordActive(ap, time.Now()) {
		return "", false
	}
	return strings.TrimSpace(ap.PathPrefix), true
}

// CreateAppPasswordWith 按给定限域属性创建应用密码(明文仅返回一次)。
func (s *AuthService) CreateAppPasswordWith(ctx context.Context, userID int64, name string, opts AppPasswordOptions) (*AppPasswordResult, error) {
	// expires_at 必须晚于当前时间:允许创建「创建即过期」的凭证没有任何正当
	// 用途,却会留下一张需要靠校验链路兜底的长期凭据。
	if opts.ExpiresAt != nil && !opts.ExpiresAt.After(time.Now()) {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "expiresAt 必须晚于当前时间")
	}
	// path_prefix 必须是已规范化的绝对路径:含 ".." / "." / 反斜杠 / 尾斜杠
	// 的输入会让前缀判定与 PermissionService 的 Normalize 结果不一致,
	// 形成绕过或误拒;根路径等于「不限域」,不允许伪装成限域。
	pathPrefix := strings.TrimSpace(opts.PathPrefix)
	if pathPrefix != "" {
		normalized := pkgpath.Normalize(pathPrefix)
		if normalized != pathPrefix || normalized == "/" {
			return nil, response.NewApiError(response.ErrCodeParamInvalid,
				"pathPrefix 需为规范化的绝对路径且不能是根")
		}
	}
	// 生成明文密码(32 字符 base64url)
	plain, err := generateRandomToken(24)
	if err != nil {
		return nil, err
	}

	// bcrypt 哈希
	hashed, err := hashPassword(plain)
	if err != nil {
		return nil, err
	}

	scope := strings.TrimSpace(opts.Scope)
	if scope == "" {
		scope = "all"
	}
	if scope != "all" && scope != "read" {
		return nil, response.NewApiError(response.ErrCodeParamInvalid, "scope 仅支持 all / read")
	}
	// read 作用域等价于只读,避免"scope=read 但其实可写"的口径分裂。
	readOnly := opts.ReadOnly || scope == "read"

	ap := &models.AppPassword{
		UserID:     userID,
		Name:       name,
		Password:   hashed,
		Scope:      scope,
		ReadOnly:   readOnly,
		PathPrefix: pathPrefix,
		ExpiresAt:  opts.ExpiresAt,
	}
	if err := s.appPassRepo.Create(ctx, ap); err != nil {
		return nil, fmt.Errorf("auth: create app password failed: %w", err)
	}

	return &AppPasswordResult{
		ID:        ap.ID,
		Name:      ap.Name,
		Password:  plain,
		CreatedAt: ap.CreatedAt,
	}, nil
}

// ListAppPasswords 列出用户的应用密码(不含明文)。
func (s *AuthService) ListAppPasswords(ctx context.Context, userID int64) ([]*models.AppPassword, error) {
	return s.appPassRepo.FindByUserID(ctx, userID)
}

// DeleteAppPassword 撤销应用密码(校验归属)。
func (s *AuthService) DeleteAppPassword(ctx context.Context, userID, apID int64) error {
	ap, err := s.appPassRepo.FindByID(ctx, apID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("auth: find app password failed: %w", err)
	}
	if ap.UserID != userID {
		return response.ErrNoPermission
	}
	if err := s.appPassRepo.Delete(ctx, apID); err != nil {
		return err
	}
	// 撤销应用密码后立即失效其校验缓存,避免缓存窗口内旧密码仍可通过。
	s.invalidateAppPasswordCache(ctx, ap.UserID)
	return nil
}

// 应用密码 bcrypt 校验结果缓存 TTL。
//
// WebDAV 客户端每个请求都会携带同一组 Basic 凭据,若不缓存,一次列表/同步操作
// 会触发 N 次 bcrypt(DefaultCost)校验,极易打满 CPU。缓存 key 为
// scloud:apppass:<userID>:HMAC-SHA256(secret, password),不存明文密码;
// 成功/失败使用不同 TTL(失败缓存更短,避免过期凭据长时间复用成功结果)。
const (
	appPassCacheSuccessTTL = 10 * time.Minute
	appPassCacheFailureTTL = time.Minute
)

// appPasswordHMAC 计算 (JWTSecret, password) 的 HMAC-SHA256 十六进制摘要,
// 作为应用密码校验缓存的 key 片段,避免在 Redis 中留存明文密码。
func (s *AuthService) appPasswordHMAC(password string) string {
	secret := ""
	if s.cfg != nil {
		secret = s.cfg.Auth.JWTSecret
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(password))
	return hex.EncodeToString(mac.Sum(nil))
}

// invalidateAppPasswordCache 删除指定用户全部应用密码校验缓存
// (key 前缀 scloud:apppass:<userID>:)。在密码变更 / 应用密码删除时调用。
func (s *AuthService) invalidateAppPasswordCache(ctx context.Context, userID int64) {
	if s.redis == nil {
		return
	}
	pattern := fmt.Sprintf("%s:%d:*", cache.KeyAppPassword, userID)
	client := s.redis.Client()
	var keys []string
	iter := client.Scan(ctx, 0, pattern, 100).Iterator()
	for iter.Next(ctx) {
		keys = append(keys, iter.Val())
		if len(keys) >= 100 {
			_, _ = s.redis.Del(ctx, keys...)
			keys = keys[:0]
		}
	}
	if err := iter.Err(); err != nil {
		logger.Warn("auth: scan app password cache failed",
			zap.String("pattern", pattern), zap.Error(err))
	}
	if len(keys) > 0 {
		_, _ = s.redis.Del(ctx, keys...)
	}
}

// VerifyAppPassword 校验 WebDAV 应用密码。
// 用于 WebDAV Basic 认证: username = 登录名, password = 应用密码。
// 返回匹配的用户。
//
// 防爆破:同一用户名验证失败 5 次锁定 15 分钟(WebDAV Basic 无验证码,
// 必须依赖失败锁定抵御离线字典攻击)。
// 性能:按 (userID, HMAC(password)) 缓存校验结果,避免 WebDAV 每请求 N 次 bcrypt。
// VerifyAppPassword 校验 WebDAV 应用密码,返回带只读标记的 UserContext。
// 应用密码的 ReadOnly 标记会透传到 WebDAV 文件系统层,用于拦截写方法。
func (s *AuthService) VerifyAppPassword(ctx context.Context, username, password string) (*UserContext, error) {
	// 失败锁定检查(R3#3: username 归一化,与查找层 LOWER 一致)
	if s.CheckAuthLocked(ctx, "apppass", usernameutil.Normalize(username)) {
		logger.Warn("auth: app password verify blocked by lockout",
			zap.String("username", username))
		return nil, response.ErrInvalidCredentials
	}

	user, err := s.userRepo.FindByUsername(ctx, username)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			s.RecordAuthFailure(ctx, "apppass", usernameutil.Normalize(username))
			return nil, response.ErrInvalidCredentials
		}
		return nil, fmt.Errorf("auth: find user failed: %w", err)
	}
	if err := s.checkAccountActive(user); err != nil {
		return nil, err
	}

	// 校验结果缓存:命中成功/失败即跳过全部 bcrypt。
	// 缓存值格式:成功 "1:<appPasswordID>:<readOnly>",失败 "0"。
	//
	// 注意:成功缓存**不是**「凭证仍有效」的充分条件 —— 凭证可能已被撤销,
	// 也可能在创建时带了 expires_at 而此刻已过期。命中后必须按 ID 回查当前
	// 记录(主键查询,成本远低于 bcrypt),否则 10 分钟缓存窗口内过期凭证仍可用。
	var cacheKey string
	if s.redis != nil {
		cacheKey = cache.AppPasswordKey(user.ID, s.appPasswordHMAC(password))
		if val, gerr := s.redis.Get(ctx, cacheKey); gerr == nil {
			if strings.HasPrefix(val, "1:") {
				parts := strings.Split(val, ":")
				apID := int64(0)
				if len(parts) >= 2 {
					if parsed, perr := strconv.ParseInt(parts[1], 10, 64); perr == nil {
						apID = parsed
					}
				}
				if apID > 0 {
					current, ferr := s.appPassRepo.FindByID(ctx, apID)
					if ferr == nil && current != nil && current.UserID == user.ID &&
						appPasswordActive(current, time.Now()) {
						s.ClearAuthFailures(ctx, "apppass", usernameutil.Normalize(username))
						if uerr := s.appPassRepo.UpdateLastUsed(ctx, apID, time.Now()); uerr != nil {
							logger.Warn("auth: update app password last_used failed", zap.Error(uerr))
						}
						ro := len(parts) >= 3 && parts[2] == "true"
						return &UserContext{
							UserID:        user.ID,
							Role:          user.Role,
							ReadOnly:      ro,
							PathPrefix:    strings.TrimSpace(current.PathPrefix),
							AppPasswordID: apID,
						}, nil
					}
				}
				// 命中缓存但记录已撤销/已过期/格式异常:作废该缓存并落到下面的
				// 遍历校验重新判定,避免旧缓存让失效凭证继续可用。
				if _, derr := s.redis.Del(ctx, cacheKey); derr != nil {
					logger.Warn("auth: drop stale app password cache failed", zap.Error(derr))
				}
			}
			if val == "0" {
				// 命中失败缓存:跳过 bcrypt,但仍计入失败锁定。
				s.RecordAuthFailure(ctx, "apppass", usernameutil.Normalize(username))
				return nil, response.ErrInvalidCredentials
			}
		}
	}

	// 遍历用户的应用密码,逐一校验
	passwords, err := s.appPassRepo.FindByUserID(ctx, user.ID)
	if err != nil {
		return nil, fmt.Errorf("auth: list app passwords failed: %w", err)
	}

	for _, ap := range passwords {
		// 过期凭证(含历史数据)必须跳过,不能仅凭 bcrypt 匹配就放行。
		if !appPasswordActive(ap, time.Now()) {
			continue
		}
		if comparePassword(ap.Password, password) == nil {
			// 校验成功,清除失败计数
			s.ClearAuthFailures(ctx, "apppass", usernameutil.Normalize(username))
			// 更新最后使用时间
			now := time.Now()
			if err := s.appPassRepo.UpdateLastUsed(ctx, ap.ID, now); err != nil {
				logger.Warn("auth: update app password last_used failed", zap.Error(err))
			}
			// 回写成功缓存(缓存值携带匹配的应用密码 ID 与只读标记,用于后续更新 last_used)。
			// 缓存 TTL 不得超过凭证剩余有效期:否则凭证已过期而缓存仍在 10 分钟
			// 窗口内,会绕过上面的过期判定(缓存命中分支另有回查兜底)。
			if cacheKey != "" {
				ttl := appPassCacheSuccessTTL
				cacheable := true
				if ap.ExpiresAt != nil {
					remain := time.Until(*ap.ExpiresAt)
					if remain <= time.Second {
						cacheable = false // 临近过期,不写缓存
					} else if remain < ttl {
						ttl = remain
					}
				}
				if cacheable {
					if err := s.redis.Set(ctx, cacheKey, fmt.Sprintf("1:%d:%t", ap.ID, ap.ReadOnly), ttl); err != nil {
						logger.Warn("auth: cache app password success failed", zap.Error(err))
					}
				}
			}
			return &UserContext{
				UserID:        user.ID,
				Role:          user.Role,
				ReadOnly:      ap.ReadOnly,
				PathPrefix:    strings.TrimSpace(ap.PathPrefix),
				AppPasswordID: ap.ID,
			}, nil
		}
	}

	s.RecordAuthFailure(ctx, "apppass", usernameutil.Normalize(username))
	// 回写失败缓存,避免对同一错误密码重复执行 bcrypt。
	if cacheKey != "" {
		if err := s.redis.Set(ctx, cacheKey, "0", appPassCacheFailureTTL); err != nil {
			logger.Warn("auth: cache app password failure failed", zap.Error(err))
		}
	}
	return nil, response.ErrInvalidCredentials
}

// ============================================================================
// OAuth / OIDC 登录
// ============================================================================
