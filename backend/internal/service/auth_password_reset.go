// Package service 的认证授权服务 —— 忘记密码 / 重置密码(邮箱验证码、发送节流、等时响应)。

package service

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"fmt"
	"go.uber.org/zap"
	"golang.org/x/crypto/bcrypt"
	"scloud/internal/cache"
	"scloud/internal/http/response"
	"scloud/internal/pkg/logger"
	"scloud/internal/pkg/mailer"
	usernameutil "scloud/internal/pkg/username"
	"strconv"
	"time"
)

// resetCodeKey Redis key 前缀,存储密码重置验证码。
const resetCodeKeyPrefix = "pwd:reset:"

// 重置验证码防爆破限制:per-username 5 次失败锁定 15 分钟。
const (
	maxResetFailAttempts = 5
	resetFailLockTTL     = 15 * time.Minute
)

// 敏感端点失败锁定共享策略:login / unlock PIN / 应用密码验证
// 失败达阈值锁定 15 分钟(计数器存 Redis,同 pwdreset 模式)。
const (
	// maxAuthFailAttempts 账号维度阈值:针对单个账号 / 单个 token 的爆破。
	maxAuthFailAttempts = 5
	// maxAuthFailAttemptsIP 来源 IP 维度阈值。
	//
	// 必须与账号维度拉开数量级:企业 NAT、校园网、同一办公出口下成百上千个用户
	// 共用同一个出口 IP,若对 IP 也用 5 次阈值,任何人只需对一个不存在的用户名
	// 连错 5 次,就能让该出口下的**所有账号(含管理员)**在 15 分钟内无法登录
	// —— 这是一个几乎零成本的拒绝服务面。
	// 因此 IP 维度只用于抵御"单源高速撞库"(阈值放宽),精确阻断交给账号维度。
	// 导出是必要的:handler 层(如 /auth/unlock)需要按同一口径判定。
	MaxAuthFailAttemptsIP = 50
	// authFailLockTTL 锁定持续时间。
	authFailLockTTL = 15 * time.Minute

	// ipFailDecayOnSuccess 登录成功时对 per-IP 失败计数的衰减量(1 = 一次成功
	// 只抵消一次失败)。
	//
	// K7:原来登录成功会**清零** per-IP 计数,于是"持任意有效账号者"可以循环
	// 「猜几次别人的密码 → 自己登录一次」把 IP 维度这道撞库兜底彻底绕开,
	// 从同一 IP 无限期喷洒(账号维度只剩 5 次/15min 的单账号限制)。
	//
	// 为什么取 1 而不是更大:在每 IP 限流(默认 200rps)已经封顶请求预算的前提下,
	// 衰减量越大,攻击者把预算花在"自证登录"上的比例反而越低 —— 设 G 次猜测/秒、
	// S 次成功/秒, Sustain 条件为 S×delta ≥ G 且 G+S = R,解得 G = R×delta/(delta+1):
	// delta=1 → 猜测只占一半预算;delta=5 → 仍占 83%。所以最小衰减量的防护效果最好,
	// 同时对 NAT 下正常用户最温和(几次成功只稀释几次失败,不会一次清零)。
	// 它把攻击成本提高约一倍,真正给"总猜测量"设天花板的是可选的每小时尝试上限
	// (见 allowLoginAttempt / Auth.LoginIPHourlyCap)。
	ipFailDecayOnSuccess = 1
)

// dummyBcryptHash 用于"用户不存在"分支的常量时间伪校验(R3#2,防用户名枚举时序侧信道)。
// 在 init 中随机生成一个有效 bcrypt 哈希,使 not-found 与 wrong-password 两条路径都执行一次
// 成本相近的 bcrypt 比较,攻击者无法仅凭响应耗时区分用户名是否存在。
var dummyBcryptHash string

func init() {
	h, err := bcrypt.GenerateFromPassword([]byte("scloud-dummy-password-for-timing-noise"), bcrypt.MinCost)
	if err != nil {
		// 极不可能失败;回退为一个静态有效 bcrypt 哈希串(任何合法格式皆可,比较必然失败)。
		h = []byte("$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZd9qJ6jFqO")
	}
	dummyBcryptHash = string(h)
}

// 忘记密码的发送节流参数。
const (
	// resetSendInterval 同一账号两次"发送重置码"的最小间隔。
	resetSendInterval = 60 * time.Second
	// resetSendIPHourlyCap 同一来源 IP 每小时的发送次数上限(跨账号累计)。
	//
	// per-账号间隔已经挡住"反复给同一个邮箱发信";这个上限对付的是另一种
	// 打法:一个 IP 轮换不同用户名,把邮件撒向许多邮箱。取值放宽到 30 是因为
	// NAT/办公网出口下多个合法用户会共享 IP,正常场景下一小时 30 次重置
	// 请求已远超实际需要。
	resetSendIPHourlyCap = 30
)

// allowPasswordResetSend 忘记密码的发送节流:per-账号 60s 一次 + per-IP 每小时上限。
//
// 为什么必须有:原实现每次调用都生成新验证码(覆盖旧码)并发送邮件,没有任何
// 频控,可被用于 ① 向同一邮箱反复发信(骚扰);② 不断覆盖合法用户刚申请到的
// 验证码,让其始终拿不到有效码(变相拒绝服务)。
//
// 两个键的顺序是刻意安排的:先判 per-账号间隔,只有"确实要发"的请求才去累加
// per-IP 计数。反过来先累加 IP 计数的话,攻击者盯着一个用户名猛刷就能把整个
// NAT 出口的配额烧光,连带影响同出口的正常用户。
//
// 被节流时的响应与"已发送"完全一致(由调用方静默返回 nil):若只对已存在账号
// 提示"发送过于频繁"、对不存在账号返回成功,这个响应差异本身就是账号枚举
// oracle。
//
// Redis 不可用时放行:此时验证码同样存不进去(调用方随后会因存储失败而报错),
// 节流只是少一层防护,不该把正常用户挡在门外。
func (s *AuthService) allowPasswordResetSend(ctx context.Context, username, ip string) bool {
	if s.redis == nil {
		return true
	}

	// 1) per-账号最小间隔:占用型 NX 键,窗口内的重复请求直接静默拦截。
	ok, err := s.redis.SetNX(ctx,
		cache.RateLimitKey("pwdreset-send", "user:"+usernameutil.Normalize(username)),
		"1", resetSendInterval)
	if err != nil {
		logger.Warn("auth: password reset send throttle failed, allowing",
			zap.String("username", usernameutil.Normalize(username)), zap.Error(err))
		return true
	}
	if !ok {
		return false
	}

	// 2) per-IP 每小时上限(只对通过间隔检查的请求计数)。
	if ip != "" {
		n, err := s.redis.IncrWithTTL(ctx, cache.RateLimitKey("pwdreset-send", "ip:"+ip), time.Hour)
		if err != nil {
			logger.Warn("auth: password reset send ip counter failed, allowing",
				zap.String("ip", ip), zap.Error(err))
			return true
		}
		if n > resetSendIPHourlyCap {
			return false
		}
	}
	return true
}

// ForgotPassword 忘记密码:生成 6 位验证码,存入 Redis(10 分钟 TTL),
// 并发送到用户绑定邮箱。
//
// 安全修复:移除"dev 模式"输出验证码的逻辑;未配置邮件服务或用户未绑定
// 邮箱时直接返回错误提示联系管理员,不生成验证码。
//
// 账号枚举防护:响应只取决于"系统是否启用邮件服务",与账号是否存在无关 ——
//   - 未启用邮件:所有请求(含不存在的用户名)返回同一条"未启用邮箱服务"提示,
//     保留"功能不可用"的可用性反馈,又不暴露账号存在性;
//   - 已启用邮件:用户不存在 / 未绑邮箱 / 发送失败 / **被发送节流拦截** 均
//     静默返回成功,差异只进日志,否则"存在但未绑邮箱"与"用户不存在"的响应
//     差异可被用来枚举账号。
//
// 发送侧节流见 allowPasswordResetSend(per-账号 60s + per-IP 每小时上限)。
func (s *AuthService) ForgotPassword(ctx context.Context, username, ip string) error {
	// 未启用邮件服务:与账号是否存在无关的统一响应
	if !s.cfg.Notify.EmailEnabled {
		return response.NewApiError(response.ErrCodeParamInvalid,
			"系统未启用邮箱服务,请联系管理员重置密码")
	}

	// 发送节流放在查用户之前:被拦截时同样静默返回,不泄露账号是否存在。
	if !s.allowPasswordResetSend(ctx, username, ip) {
		logger.Info("auth: password reset send throttled",
			zap.String("username", usernameutil.Normalize(username)), zap.String("ip", ip))
		return nil
	}

	user, err := s.userRepo.FindByUsername(ctx, username)
	if err != nil {
		// 用户不存在 — 静默返回,不泄露用户是否存在
		return nil
	}

	// 用户未绑定邮箱:同样静默返回(报错会与"用户不存在"形成可枚举的响应差异)
	if user.Email == nil || *user.Email == "" {
		logger.Warn("auth: forgot password skipped, user has no mailbox",
			zap.Int64("user_id", user.ID))
		return nil
	}

	// 生成 6 位数字验证码
	code, err := generateResetCode()
	if err != nil {
		return fmt.Errorf("auth: generate reset code failed: %w", err)
	}

	// 存入 Redis,TTL 10 分钟
	key := resetCodeKeyPrefix + username
	if err := s.redis.Set(ctx, key, code, 10*time.Minute); err != nil {
		return fmt.Errorf("auth: store reset code failed: %w", err)
	}

	// 发送邮件(如果配置了 SMTP)
	if err := s.sendResetEmail(*user.Email, username, code); err != nil {
		logger.Warn("auth: send reset email failed", zap.Error(err))
		// 邮件发送失败不影响流程,验证码已在 Redis 中
	}

	return nil
}

// ResetPassword 重置密码:校验验证码,更新密码。
//
// 流程:
//  1. 校验验证码失败次数(per-username 5 次失败锁定 15 分钟)。
//  2. 从 Redis 取出验证码,常量时间比较校验是否匹配。
//  3. 校验新密码强度。
//  4. bcrypt 哈希新密码,更新用户记录。
//  5. 删除 Redis 中的验证码(一次性使用),并吊销该用户全部会话。
func (s *AuthService) ResetPassword(ctx context.Context, username, code, newPassword string) error {
	// 验证码失败次数限制:防止对 6 位验证码的暴力枚举
	failKey := cache.RateLimitKey("pwdreset", username)
	if s.redis != nil {
		if val, err := s.redis.Get(ctx, failKey); err == nil {
			if cnt, convErr := strconv.Atoi(val); convErr == nil && cnt >= maxResetFailAttempts {
				// 同登录锁定:锁定是频率限制结果,用 429 让客户端退避。
				return response.ErrTooManyRequests
			}
		}
	}

	// 从 Redis 取验证码
	key := resetCodeKeyPrefix + username
	storedCode, err := s.redis.Get(ctx, key)
	if err != nil || storedCode == "" {
		return response.NewApiError(response.ErrCodeParamInvalid, "验证码无效或已过期")
	}

	// 常量时间比较,防止时序侧信道泄露
	if subtle.ConstantTimeCompare([]byte(storedCode), []byte(code)) != 1 {
		// 记录失败次数并设置 TTL(首次失败时)
		if s.redis != nil {
			// 原子计数 + 首次设 TTL,避免异常时留下永久计数键把用户永久锁死。
			if _, incrErr := s.redis.IncrWithTTL(ctx, failKey, resetFailLockTTL); incrErr != nil {
				logger.Warn("auth: record pwdreset failure failed", zap.Error(incrErr))
			}
		}
		return response.NewApiError(response.ErrCodeParamInvalid, "验证码错误")
	}

	// 验证成功,清除失败计数
	_, _ = s.redis.Del(ctx, failKey)

	// 校验密码强度
	if !validatePasswordStrength(newPassword) {
		return response.NewApiError(response.ErrCodeParamInvalid, "密码强度不足,需至少 8 位且包含大写字母、小写字母和数字")
	}

	// 查找用户
	user, err := s.userRepo.FindByUsername(ctx, username)
	if err != nil {
		return response.NewApiError(response.ErrCodeParamInvalid, "用户不存在")
	}

	// 哈希新密码
	hashed, err := hashPassword(newPassword)
	if err != nil {
		return err
	}

	// 更新密码
	user.Password = hashed
	if err := s.userRepo.Update(ctx, user); err != nil {
		return fmt.Errorf("auth: update password failed: %w", err)
	}

	// 删除 Redis 中的验证码
	_, _ = s.redis.Del(ctx, key)

	// 吊销该用户全部会话:密码已变更,旧 refresh 会话全部失效
	s.revokeAllSessions(ctx, user.ID)

	// 密码变更后失效该用户全部应用密码校验缓存。
	s.invalidateAppPasswordCache(ctx, user.ID)

	logger.Info("auth: password reset success",
		zap.Int64("user_id", user.ID),
		zap.String("username", username),
	)

	return nil
}

// sendResetEmail 发送密码重置邮件。
func (s *AuthService) sendResetEmail(to, username, code string) error {
	cfg := s.cfg.Notify
	if cfg.SMTPHost == "" || cfg.SMTPFrom == "" {
		return fmt.Errorf("SMTP not configured")
	}

	senderName := cfg.SenderName
	if senderName == "" {
		senderName = "SCloud"
	}

	subject := "SCloud 密码重置验证码"
	body := fmt.Sprintf("您好 %s,\n\n您正在重置 SCloud 账户密码。\n\n验证码: %s\n\n该验证码 10 分钟内有效,请尽快完成重置。\n\n如果不是您本人操作,请忽略此邮件。\n\n-- SCloud", username, code)

	// 统一走 mailer:与"测试邮件""病毒通知"同一套连接策略。
	// 此前这里用裸 smtp.SendMail,忽略 smtp_ssl/smtp_tls —— 按 465 部署时
	// 测试邮件能发、重置密码邮件必失败,而后者是用户自助找回账号的唯一通道。
	return mailer.Send(mailer.Config{
		Host:       cfg.SMTPHost,
		Port:       cfg.SMTPPort,
		From:       cfg.SMTPFrom,
		User:       cfg.SMTPUser,
		Password:   cfg.SMTPPassword,
		TLS:        cfg.SMTPTLS,
		SSL:        cfg.SMTPSSL,
		SenderName: senderName,
	}, to, subject, body)
}

// generateResetCode 生成 6 位数字验证码。
// 安全修复:随机源失败时直接返回错误,而不是降级为可预测的时间戳。
func generateResetCode() (string, error) {
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("auth: generate reset code failed: %w", err)
	}
	for i := range b {
		b[i] = byte('0' + (int(b[i]) % 10))
	}
	return string(b), nil
}
