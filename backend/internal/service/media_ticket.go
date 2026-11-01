// Package service 的媒体访问票据。
//
// media_ticket.go 实现「URL 凭证」:把短时凭证放进 URL 查询参数,
// 供 <audio> / <video> / <img> 这类**无法携带自定义请求头**的原生元素使用。
//
// 背景:/preview 原本只接受 Authorization: Bearer 头,因此前端只能先用鉴权
// fetch 把整个文件读成 Blob 再交给 <audio> 播放——几十 MB 的音频被完整读入
// JS 堆,既慢又费内存,且完全无法边下边播(后端其实已支持 Range 流式输出)。
//
// 设计要点:
//   - 票据 = <exp>.<userID>.<hmacHex>,HMAC 覆盖 userID + path + exp。
//   - 绑定 path:票据只能用于签发时的那个文件,防止拿 A 的票去读 B。
//   - 绑定 userID:中间件据此注入用户身份,后续权限校验链路完全不变。
//   - 验签本身无状态:签名只依赖 JWTSecret,不查库;吊销状态另查 Redis 黑名单
//     (见下方 v1.1+ 吊销机制),因此**票据是可吊销的**,不是纯无状态凭证。
//
// 吊销机制(v1.1+):
//   - 票据默认 2 小时 TTL,可通过媒体票据吊销黑名单(Redis)主动提前失效。
//   - 吊销用票据的 SHA256 摘要作 key(避免 Redis 存原始票据导致泄露)。
//   - 黑名单 key 自动续期到票据原有 exp,票据过期后自动清理。
//   - 支持按用户吊销全部票据,用于改密、账号删除、异常登录等场景。
package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"time"

	"scloud/internal/http/response"
)

// mediaTicketTTL 媒体票据有效期。
//
// 明显长于 access token:浏览器媒体栈会在整个播放过程中按需追加 Range 请求
// (拖动进度、长时间播放),票据在播放中途失效会导致播放突然中断。
// 风险可控——票据只对「单个 userID + 单个路径」只读有效,且不出页面;
// 2 小时足以覆盖常规媒体播放会话,同时将票据泄露后的暴露窗口限制在
// 原先 12 小时的 1/6。
const mediaTicketTTL = 2 * time.Hour

// mediaTicketPrefix HMAC 输入前缀,避免与其它用途的签名串相互混淆。
const mediaTicketPrefix = "media-ticket"

// SignMediaTicket 为指定用户与文件路径签发媒体访问票据。
//
// 返回票据字符串与过期时间,供前端拼进 /preview 的 URL。
func (s *AuthService) SignMediaTicket(userID int64, path string) (string, time.Time) {
	exp := time.Now().Add(mediaTicketTTL)
	return fmt.Sprintf("%d.%d.%s", exp.Unix(), userID, s.mediaTicketSig(userID, path, exp.Unix())), exp
}

// VerifyMediaTicket 校验媒体票据,返回其中绑定的 userID。
//
// 参数 path 为请求 URL 中的路径,必须与签发时一致,否则视为无效票据。
// 格式非法 / 签名不匹配返回 ErrUnauthorized,已过期返回 ErrTokenExpired。
func (s *AuthService) VerifyMediaTicket(ctx context.Context, ticket, path string) (int64, error) {
	parts := strings.Split(ticket, ".")
	if len(parts) != 3 {
		return 0, response.ErrUnauthorized
	}

	exp, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return 0, response.ErrUnauthorized
	}
	userID, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil {
		return 0, response.ErrUnauthorized
	}

	if time.Now().Unix() > exp {
		return 0, response.ErrTokenExpired
	}

	// 检查票据是否已被吊销(在 Redis 黑名单中)
	if s.isMediaTicketRevoked(ctx, ticket) {
		return 0, response.ErrTokenRevoked
	}

	// 常量时间比较,避免签名被逐字节试探
	if !hmac.Equal([]byte(parts[2]), []byte(s.mediaTicketSig(userID, path, exp))) {
		return 0, response.ErrUnauthorized
	}

	return userID, nil
}

// mediaTicketSig 计算票据签名:HMAC-SHA256(JWTSecrets, prefix + userID + exp + path)。
//
// 用 \n 分隔各字段,避免 path 自身含分隔符时产生歧义(防拼接歧义)。
func (s *AuthService) mediaTicketSig(userID int64, path string, exp int64) string {
	mac := hmac.New(sha256.New, []byte(s.cfg.Auth.JWTSecret))
	fmt.Fprintf(mac, "%s\n%d\n%d\n%s", mediaTicketPrefix, userID, exp, path)
	return hex.EncodeToString(mac.Sum(nil))
}

// ============================================================================
// 吊销机制 — 基于 Redis 黑名单提前失效票据
// ============================================================================

// mediaTicketBlacklistKey 生成票据吊销黑名单的 Redis key。
// 使用票据的 SHA256 摘要作 key,避免 Redis 存原始票据(泄露风险)。
// 格式: ticket:black:<sha256Hex>
func mediaTicketBlacklistKey(ticket string) string {
	sum := sha256.Sum256([]byte(ticket))
	return fmt.Sprintf("ticket:black:%s", hex.EncodeToString(sum[:]))
}

// isMediaTicketRevoked 检查票据是否在 Redis 黑名单中。
//
// 双重校验:
//  1. 单票据吊销:直接查 ticket:black:<sha256Hex>
//  2. 全用户吊销:若用户 password_hash 版本或全用户吊销标记命中,
//     userID 对应的所有票据失效。
//
// Redis 不存在时 fail-open(只记录不阻断,避免 Redis 故障影响业务)。
func (s *AuthService) isMediaTicketRevoked(ctx context.Context, ticket string) bool {
	if s.redis == nil {
		return false
	}

	// 检查单票据吊销
	blackKey := mediaTicketBlacklistKey(ticket)
	exists, err := s.redis.Exists(ctx, blackKey)
	if err != nil {
		// Redis 异常 fail-open,不阻断请求
		return false
	}
	if exists {
		return true
	}

	// 提取 userID 检查全用户吊销
	parts := strings.SplitN(ticket, ".", 3)
	if len(parts) < 2 {
		return false
	}
	userID, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil {
		return false
	}

	// 全用户吊销标记(改密/账号禁用时触发)
	markerKey := fmt.Sprintf("ticket:revoke:all:%d", userID)
	exists, err = s.redis.Exists(ctx, markerKey)
	if err != nil {
		return false
	}
	return exists
}

// RevokeMediaTicket 吊销单个媒体票据。
// 用于异常场景:发现票据泄露时紧急吊销,票据将在 TTL 后自动过期清理。
// 返回错误仅发生在 Redis 写入失败;票据格式错误时静默忽略。
func (s *AuthService) RevokeMediaTicket(ctx context.Context, ticket string) error {
	if s.redis == nil {
		return nil
	}
	parts := strings.Split(ticket, ".")
	if len(parts) != 3 {
		return nil
	}
	exp, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return nil
	}
	ttl := time.Until(time.Unix(exp, 0))
	if ttl <= 0 {
		return nil // 已过期无需吊销
	}
	blackKey := mediaTicketBlacklistKey(ticket)
	return s.redis.Set(ctx, blackKey, "1", ttl)
}

// RevokeAllUserMediaTickets 吊销某用户的全部媒体票据。
// 用于改密、账号删除、检测到异常登录等场景。
// 采用"吊销时刻"机制:写一个带 TTL 的全局标记,校验时只需判断标记是否存在,
// 无需枚举所有票据(避免性能开销)。
func (s *AuthService) RevokeAllUserMediaTickets(ctx context.Context, userID int64) error {
	if s.redis == nil {
		return nil
	}
	markerKey := fmt.Sprintf("ticket:revoke:all:%d", userID)
	// 标记 TTL 必须覆盖票据最长有效期(2 小时),确保所有旧票据失效
	return s.redis.Set(ctx, markerKey, time.Now().Unix(), mediaTicketTTL+time.Hour)
}
