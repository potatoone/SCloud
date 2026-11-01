package mailer

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"fmt"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"
)

// fakeSMTPServer 一个最小 SMTP 服务器:只实现让 smtp.Client 走完会话所需的指令。
// useTLS 为 true 时监听器本身是 TLS(用于验证 implicit TLS 路径)。
type fakeSMTPServer struct {
	ln       net.Listener
	useTLS   bool
	gotMail  chan string // 收到的 DATA 内容
	authSeen chan bool
}

// startFakeSMTP 在随机端口启动假服务器,返回地址与服务器实例。
// 同时返回自签名证书池,供客户端注入信任(私有 CA 场景的生产用法)。
func startFakeSMTP(t *testing.T, useTLS bool) (*fakeSMTPServer, string, *x509.CertPool) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen failed: %v", err)
	}
	var roots *x509.CertPool
	if useTLS {
		cert := selfSignedCert(t)
		roots = x509.NewCertPool()
		roots.AddCert(cert.Leaf)
		ln = tls.NewListener(ln, &tls.Config{Certificates: []tls.Certificate{cert}})
	}
	s := &fakeSMTPServer{
		ln:       ln,
		useTLS:   useTLS,
		gotMail:  make(chan string, 4),
		authSeen: make(chan bool, 4),
	}
	go s.serve()
	t.Cleanup(func() { _ = ln.Close() })
	return s, ln.Addr().String(), roots
}

// serve 逐连接处理 SMTP 会话。
func (s *fakeSMTPServer) serve() {
	for {
		conn, err := s.ln.Accept()
		if err != nil {
			return
		}
		go s.handle(conn)
	}
}

func (s *fakeSMTPServer) handle(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	r := bufio.NewReader(conn)
	w := bufio.NewWriter(conn)
	write := func(format string, a ...any) {
		fmt.Fprintf(w, format, a...)
		_ = w.Flush()
	}

	write("220 fake.smtp ESMTP ready\r\n")
	inData := false
	var data strings.Builder
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		if inData {
			if line == "." {
				inData = false
				s.gotMail <- data.String()
				write("250 2.0.0 Ok: queued\r\n")
				continue
			}
			data.WriteString(line + "\r\n")
			continue
		}
		upper := strings.ToUpper(line)
		switch {
		case strings.HasPrefix(upper, "EHLO"):
			write("250-fake.smtp\r\n250-AUTH PLAIN\r\n250 OK\r\n")
		case strings.HasPrefix(upper, "HELO"):
			write("250 fake.smtp\r\n")
		case strings.HasPrefix(upper, "AUTH"):
			s.authSeen <- true
			write("235 2.7.0 Authentication successful\r\n")
		case strings.HasPrefix(upper, "MAIL FROM"):
			write("250 2.1.0 Ok\r\n")
		case strings.HasPrefix(upper, "RCPT TO"):
			write("250 2.1.5 Ok\r\n")
		case strings.HasPrefix(upper, "DATA"):
			inData = true
			data.Reset()
			write("354 End data with <CR><LF>.<CR><LF>\r\n")
		case strings.HasPrefix(upper, "QUIT"):
			write("221 2.0.0 Bye\r\n")
			return
		default:
			write("250 OK\r\n")
		}
	}
}

// selfSignedCert 生成带 127.0.0.1 SAN 的自签名证书,供 TLS 监听器使用。
func selfSignedCert(t *testing.T) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key failed: %v", err)
	}
	tmpl := x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
		IsCA:                  true,
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("create cert failed: %v", err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("parse cert failed: %v", err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}
}

// TestSend_Plain 明文路径:能完整走完会话并投递邮件。
func TestSend_Plain(t *testing.T) {
	srv, addr, _ := startFakeSMTP(t, false)
	host, portStr, _ := net.SplitHostPort(addr)
	var port int
	fmt.Sscanf(portStr, "%d", &port)

	err := Send(Config{Host: host, Port: port, From: "noreply@scloud.test"}, "to@scloud.test", "主题", "正文")
	if err != nil {
		t.Fatalf("Send failed: %v", err)
	}

	select {
	case mail := <-srv.gotMail:
		for _, want := range []string{"From: noreply@scloud.test", "To: to@scloud.test", "Subject: 主题", "正文"} {
			if !strings.Contains(mail, want) {
				t.Errorf("邮件缺少 %q,实际:\n%s", want, mail)
			}
		}
	case <-time.After(2 * time.Second):
		t.Fatal("未收到邮件数据")
	}
}

// TestSend_ImplicitTLS SSL 路径:必须走 implicit TLS(连接即加密)。
//
// 用一个明文监听器来验证"确实走了 TLS":若实现退回明文连接,
// smtp.NewClient 会因收到 220 前的 TLS 记录而握手失败。
func TestSend_ImplicitTLS(t *testing.T) {
	srv, addr, roots := startFakeSMTP(t, true) // TLS 监听器
	host, portStr, _ := net.SplitHostPort(addr)
	var port int
	fmt.Sscanf(portStr, "%d", &port)

	err := Send(Config{
		Host: host, Port: port, From: "noreply@scloud.test",
		SSL: true, User: "u", Password: "p", RootCAs: roots,
	}, "to@scloud.test", "主题", "正文")
	if err != nil {
		t.Fatalf("Send over TLS failed: %v", err)
	}

	select {
	case mail := <-srv.gotMail:
		if !strings.Contains(mail, "Subject: 主题") {
			t.Errorf("邮件内容异常: %s", mail)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("未收到邮件数据")
	}
	// TLS 路径下认证也应发生(配置了用户名)
	select {
	case <-srv.authSeen:
	case <-time.After(time.Second):
		t.Error("TLS 路径未执行 AUTH")
	}
}

// TestSend_NotConfigured 未配置 host/from 时直接报错,不去连服务器。
func TestSend_NotConfigured(t *testing.T) {
	if err := Send(Config{Host: "", From: ""}, "to@x.test", "s", "b"); err == nil {
		t.Error("未配置时应报错")
	}
}

// TestConfigAddr 端口缺省值。
func TestConfigAddr(t *testing.T) {
	if got := (Config{Host: "h", Port: 0}).Addr(); got != "h:25" {
		t.Errorf("Addr() = %q, want h:25", got)
	}
	if got := (Config{Host: "h", Port: 465}).Addr(); got != "h:465" {
		t.Errorf("Addr() = %q, want h:465", got)
	}
}

// TestConfigAuth 未配置用户时不返回认证(内网中继场景)。
func TestConfigAuth(t *testing.T) {
	if (Config{Host: "h"}).Auth() != nil {
		t.Error("无用户时不应返回 auth")
	}
	if (Config{Host: "h", User: "u", Password: "p"}).Auth() == nil {
		t.Error("有用户时应返回 auth")
	}
}
