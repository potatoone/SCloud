// Package mailer 提供统一的 SMTP 邮件发送实现。
//
// 为什么需要这个包:邮件发送原先有三份各自为政的实现 ——
//   - 管理后台"测试邮件"(admin_auth_handler):支持 465 implicit TLS;
//   - 病毒扫描通知(tasks/virus_notify):只支持 STARTTLS,且配置结构里没有 SSL 字段;
//   - 密码重置验证码(auth_service):裸 smtp.SendMail,SSL/TLS 都不管。
//
// 后果是同一个 notification 配置在不同路径下行为不一致:按 465(SSL)部署时,
// 测试邮件能发出去,病毒通知与重置密码邮件却必然失败 —— 而后者恰恰是
// 用户自助找回账号的唯一通道。本包把连接策略收敛到一处,三个调用方共用。
package mailer

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"net/smtp"
	"time"
)

// dialTimeout SMTP 连接超时。与既有的 virus_notify 实现保持一致。
const dialTimeout = 10 * time.Second

// Config SMTP 连接配置(与 config.NotificationConfig 同构,由调用方转换)。
type Config struct {
	Host     string
	Port     int
	From     string
	User     string
	Password string
	// TLS STARTTLS(通常 587):明文连接升级为加密。
	TLS bool
	// SSL implicit TLS(通常 465):连接建立时即加密。
	// 与 TLS 同时为 true 时以 SSL 优先(465 端口不存在 STARTTLS 语义)。
	SSL bool
	// SenderName 发件人显示名(From 头的显示部分);为空时只用地址。
	SenderName string
	// RootCAs 额外信任的根证书池。nil = 只用系统根证书(默认,推荐)。
	//
	// 存在的原因:企业内网 SMTP 常用自签名/私有 CA 证书,系统根证书不信任。
	// 注入自定义池只会**扩充**信任集合,不会关闭校验 —— 与 InsecureSkipVerify
	// 有本质区别,后者会让中间人攻击可行,这里刻意不提供。
	RootCAs *x509.CertPool
}

// Addr 返回 "host:port"。Port <= 0 时退化为 25(标准 SMTP)。
func (c Config) Addr() string {
	port := c.Port
	if port <= 0 {
		port = 25
	}
	return fmt.Sprintf("%s:%d", c.Host, port)
}

// Auth 返回 SMTP 认证;未配置用户名时不认证(内网中继场景)。
func (c Config) Auth() smtp.Auth {
	if c.User == "" {
		return nil
	}
	return smtp.PlainAuth("", c.User, c.Password, c.Host)
}

// Send 发送一封纯文本邮件(to 为单个收件人)。
//
// 连接策略:
//   - SSL=true  → tls.Dial 建立 implicit TLS 连接(465);
//   - TLS=true  → 明文连接,服务端 advertise STARTTLS 时升级;
//   - 均为 false → 明文连接(仅限可信内网中继)。
//
// 两种加密路径都强制 TLS 1.2 最低版本与证书校验(ServerName=Host)。
func Send(cfg Config, to, subject, body string) error {
	if cfg.Host == "" || cfg.From == "" {
		return fmt.Errorf("mailer: SMTP 未配置(host/from 为空)")
	}
	addr := cfg.Addr()
	auth := cfg.Auth()

	msg := buildMessage(cfg, to, subject, body)

	if cfg.SSL {
		return sendImplicitTLS(addr, cfg.Host, auth, cfg.From, []string{to}, msg, cfg.RootCAs)
	}
	return sendWithStartTLS(addr, cfg.Host, auth, cfg.From, []string{to}, msg, cfg.TLS, cfg.RootCAs)
}

// sendImplicitTLS 通过 implicit TLS(通常 465)发送。
func sendImplicitTLS(addr, host string, auth smtp.Auth, from string, to []string, msg []byte, roots *x509.CertPool) error {
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: dialTimeout}, "tcp", addr, &tls.Config{
		ServerName: host,
		MinVersion: tls.VersionTLS12,
		RootCAs:    roots,
	})
	if err != nil {
		return fmt.Errorf("mailer: TLS 连接 %s 失败: %w", addr, err)
	}
	defer conn.Close()

	client, err := smtp.NewClient(conn, host)
	if err != nil {
		return fmt.Errorf("mailer: SMTP 握手失败: %w", err)
	}
	defer client.Close()
	return deliver(client, auth, from, to, msg)
}

// sendWithStartTLS 明文连接 + 可选 STARTTLS 升级。
func sendWithStartTLS(addr, host string, auth smtp.Auth, from string, to []string, msg []byte, useTLS bool, roots *x509.CertPool) error {
	conn, err := net.DialTimeout("tcp", addr, dialTimeout)
	if err != nil {
		return fmt.Errorf("mailer: 连接 %s 失败: %w", addr, err)
	}
	defer conn.Close()

	client, err := smtp.NewClient(conn, host)
	if err != nil {
		return fmt.Errorf("mailer: SMTP 握手失败: %w", err)
	}
	defer client.Close()

	if useTLS {
		if ok, _ := client.Extension("STARTTLS"); ok {
			if err := client.StartTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12, RootCAs: roots}); err != nil {
				return fmt.Errorf("mailer: STARTTLS 升级失败: %w", err)
			}
		}
		// 服务端不支持 STARTTLS 时按明文继续:与既有实现一致,
		// 由部署方保证 587 等服务端确实支持升级。
	}
	return deliver(client, auth, from, to, msg)
}

// deliver 走标准 SMTP 会话投递一封邮件。
func deliver(client *smtp.Client, auth smtp.Auth, from string, to []string, msg []byte) error {
	if auth != nil {
		if err := client.Auth(auth); err != nil {
			return fmt.Errorf("mailer: SMTP 认证失败: %w", err)
		}
	}
	if err := client.Mail(from); err != nil {
		return fmt.Errorf("mailer: MAIL FROM 失败: %w", err)
	}
	for _, rcpt := range to {
		if err := client.Rcpt(rcpt); err != nil {
			return fmt.Errorf("mailer: RCPT TO %s 失败: %w", rcpt, err)
		}
	}
	w, err := client.Data()
	if err != nil {
		return fmt.Errorf("mailer: DATA 失败: %w", err)
	}
	if _, err := w.Write(msg); err != nil {
		return fmt.Errorf("mailer: 写入邮件体失败: %w", err)
	}
	if err := w.Close(); err != nil {
		return fmt.Errorf("mailer: 关闭邮件体失败: %w", err)
	}
	return client.Quit()
}
