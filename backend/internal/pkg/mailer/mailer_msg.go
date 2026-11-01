package mailer

import (
	"fmt"
	"strings"
)

// buildMessage 组装一封纯文本邮件(RFC 5322 头 + CRLF 行尾)。
//
// From 头带显示名:与既有的三处实现保持同一格式("<SenderName> <from@host>"),
// 避免收件箱里的发件人显示发生变化。
func buildMessage(cfg Config, to, subject, body string) []byte {
	from := cfg.From
	if cfg.SenderName != "" {
		from = fmt.Sprintf("%s <%s>", cfg.SenderName, cfg.From)
	}
	msg := strings.Join([]string{
		"From: " + from,
		"To: " + to,
		"Subject: " + subject,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=UTF-8",
		"",
		body,
	}, "\r\n")
	return []byte(msg)
}
