// Package service 的认证授权服务 —— 登录失败锁定与防爆破。
//
// 从 auth_service.go 拆出(K30),内容与拆分前逐行一致。

package service

import (
	"context"
	"errors"
	"go.uber.org/zap"
	"scloud/internal/cache"
	"scloud/internal/pkg/logger"
	usernameutil "scloud/internal/pkg/username"
	"strconv"
	"time"
)

func (s *AuthService) CheckAuthLocked(ctx context.Context, scope, key string) bool {
	return s.CheckAuthLockedWith(ctx, scope, key, maxAuthFailAttempts)
}

// CheckAuthLockedWith 以自定义阈值检查失败锁定。
//
// 来源 IP 与账号必须用不同阈值(见 maxAuthFailAttemptsIP):IP 是共享维度,
// 阈值过低会让"一个出口 IP 上的任意 5 次失败"变成对所有账号的拒绝服务。
func (s *AuthService) CheckAuthLockedWith(ctx context.Context, scope, key string, max int) bool {
	if s.redis == nil {
		return false
	}
	val, err := s.redis.Get(ctx, cache.RateLimitKey(scope, key))
	if err != nil {
		if !errors.Is(err, cache.ErrNil) {
			logger.Warn("auth: check auth lock failed, fail-open",
				zap.String("scope", scope), zap.Error(err))
		}
		return false
	}
	cnt, convErr := strconv.Atoi(val)
	return convErr == nil && cnt >= max
}

// RecordAuthFailure 记录一次认证失败;首次失败时设置锁定 TTL。
func (s *AuthService) RecordAuthFailure(ctx context.Context, scope, key string) {
	if s.redis == nil {
		return
	}
	fKey := cache.RateLimitKey(scope, key)
	// 原子递增 + 首次设 TTL(单条 Lua):两步分离时若 Expire 未生效,
	// 计数键会永久驻留,账号/IP 被永久锁定且无法自愈。
	if _, err := s.redis.IncrWithTTL(ctx, fKey, authFailLockTTL); err != nil {
		logger.Warn("auth: record auth failure failed", zap.Error(err))
	}
}

// lockedVerifyInterval 账号被锁定期间,"自解锁校验"的最小间隔。
//
// 作用:开启 unlock_on_correct_password 后,锁定窗口内的请求也会走到 bcrypt。
// 若不节流,攻击者就能把一个"本该零成本拒绝"的状态变成"无限次驱动 bcrypt"
// 的 CPU 放大器。压到每账号每 IP 每 10 秒一次后,账号主人最多等 10 秒即可
// 用正确密码进入,攻击者的猜测速率则被压在 6 次/分钟(且每次都计失败,
// 会继续推高 IP 维度计数直至触发 IP 锁定)。
const lockedVerifyInterval = 10 * time.Second

// unlockOnCorrectPasswordEnabled 读取"锁定期间允许正确密码自解锁"开关。
// 纯 config 项(未接入热更 KV):这是安全语义开关,改它应当伴随重启与变更评审,
// 不适合在管理后台随手拨动。
func (s *AuthService) unlockOnCorrectPasswordEnabled() bool {
	return s.cfg != nil && s.cfg.Auth.UnlockOnCorrectPassword
}

// allowLockedVerify 在账号锁定期间放行一次密码校验(带节流)。
// 返回 true 表示本次可以做真实密码校验。Redis 不可用时保守放行:
// 此时锁定检查本身也是 fail-open,拒绝只会让自解锁通道形同虚设。
func (s *AuthService) allowLockedVerify(ctx context.Context, username, ip string) bool {
	if s.redis == nil {
		return true
	}
	key := cache.RateLimitKey("unlockverify",
		"user:"+usernameutil.Normalize(username)+":ip:"+ip)
	ok, err := s.redis.SetNX(ctx, key, "1", lockedVerifyInterval)
	if err != nil {
		logger.Warn("auth: locked-verify throttle failed, allow once",
			zap.String("user", username), zap.Error(err))
		return true
	}
	return ok
}

// ClearAuthFailures 清除指定 scope+key 的失败计数(认证成功后调用)。
func (s *AuthService) ClearAuthFailures(ctx context.Context, scope, key string) {
	if s.redis == nil {
		return
	}
	_, _ = s.redis.Del(ctx, cache.RateLimitKey(scope, key))
}

// loginUserLockKey 登录失败锁定的"账号维度"键。
//
// 归一化必须在"写 / 读 / 清"三侧完全一致:
//   - 写:recordLoginFailure
//   - 读:Login 的账号维度锁定检查
//   - 清:登录成功的 ClearAuthFailures、管理员解锁(admin_service.UnlockUserLogin)
//
// 任一侧漏掉归一化都会变成"能加锁、解不了锁":攻击者用 alice 打满计数后,
// 账号主人用 Alice 登录成功清掉的却是另一条键,仍然被挡在门外直到 TTL 过期
// —— 这正好会让"正确密码自解锁"这条补救通道失效,所以收敛成单一构造函数。
func loginUserLockKey(username string) string {
	return "user:" + usernameutil.Normalize(username)
}

// decayIPLoginFailures 登录成功时衰减 per-IP 失败计数(不清零)。
//
// 与 ClearAuthFailures 的区别就在这里:账号维度的计数可以安全清零(本人登录成功
// 即证明不是爆破),但 IP 维度是共享维度,清零等于给"猜几次 + 自己登录一次"的
// 喷洒打法免费续命(K7)。衰减则要求每次猜测都付出一次成功登录来自证。
func (s *AuthService) decayIPLoginFailures(ctx context.Context, ip string) {
	if s.redis == nil {
		return
	}
	after, err := s.redis.DecayCounter(ctx, cache.RateLimitKey("login", "ip:"+ip), ipFailDecayOnSuccess)
	if err != nil {
		// 衰减失败不影响登录本身:失败计数仍会在 TTL 后自然过期,
		// 这里只是少了一层防护,把用户挡在门外得不偿失。
		logger.Warn("auth: decay ip login failures failed",
			zap.String("ip", ip), zap.Error(err))
		return
	}
	if after > 0 {
		logger.Debug("auth: ip login failure counter decayed",
			zap.String("ip", ip), zap.Int64("after", after))
	}
}

// allowLoginAttempt 单 IP 每小时登录尝试上限(可选加固,K7 的兜底层)。
//
// 与失败计数的区别:这个计数器**成功登录也不重置**,只增不减,因此给"单 IP 总
// 猜测量"设了一个天花板 —— 失败计数可以靠衰减绕过,总尝试量绕不过。
// 关闭(阈值 <= 0)时不计数、不检查,保持原有行为。
//
// 放在登录流程最前面:既保证统计到每一次尝试(含被锁定检查拒掉的),又能在超限时
// 直接返回,省下后面的 bcrypt 与 DB 查询 —— 拦截路径是净收益。
// 计数失败(fail-open)时放行:限流组件故障不该把所有人挡在门外。
func (s *AuthService) allowLoginAttempt(ctx context.Context, username, ip, ua string) bool {
	limit := s.cfg.Auth.LoginIPHourlyCap
	if limit <= 0 || s.redis == nil {
		return true
	}
	n, err := s.redis.IncrWithTTL(ctx, cache.RateLimitKey("login-attempts", "ip:"+ip), time.Hour)
	if err != nil {
		logger.Warn("auth: login attempt counter failed, allowing",
			zap.String("ip", ip), zap.Error(err))
		return true
	}
	if n > int64(limit) {
		s.recordLog(ctx, 0, username, "login", "", ip, ua, "blocked", "触发单 IP 每小时登录尝试上限")
		logger.Warn("auth: login blocked by per-ip hourly attempt cap",
			zap.String("ip", ip), zap.Int64("count", n), zap.Int("limit", limit))
		return false
	}
	return true
}

// recordLoginFailure 记录一次登录失败:同时累计 per-IP 与 per-username 计数。
// R3#3: username 归一化(小写+去空白),与查找层 LOWER 一致,避免 "Alice"/"alice" 绕过锁定。
func (s *AuthService) recordLoginFailure(ctx context.Context, username, ip string) {
	s.RecordAuthFailure(ctx, "login", "ip:"+ip)
	s.RecordAuthFailure(ctx, "login", loginUserLockKey(username))
}

// LogSecurityEvent 对外暴露的安全日志入口,供 handler 记录
