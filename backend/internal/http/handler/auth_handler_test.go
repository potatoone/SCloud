package handler

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	"scloud/internal/models"
	"scloud/internal/service"
)

func init() {
	gin.SetMode(gin.TestMode)
}

// newAuthTestContext 构造仅含请求的 gin 测试上下文。
func newAuthTestContext(req *http.Request) *gin.Context {
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = req
	return c
}

// TestExtractRefreshToken 验证 refresh token 的三通道提取顺序与空值处理。
func TestExtractRefreshToken(t *testing.T) {
	const token = "tok-abc123"

	cases := []struct {
		name      string
		cookie    string
		header    string
		body      string
		wantToken string
		wantSrc   refreshTokenSource
	}{
		{"cookie 优先于头与请求体", token, "header-tok", "body-tok", token, refreshTokenSourceCookie},
		{"无 cookie 时回退请求头", "", "header-tok", "body-tok", "header-tok", refreshTokenSourceHeader},
		{"无 cookie 与头时回退请求体", "", "", "body-tok", "body-tok", refreshTokenSourceBody},
		{"全空返回未提供", "", "", "", "", refreshTokenSourceNone},
		{"头与体为空白视为未提供", "", "   ", "   ", "", refreshTokenSourceNone},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/refresh", nil)
			if tc.cookie != "" {
				req.AddCookie(&http.Cookie{Name: "refresh_token", Value: tc.cookie})
			}
			if tc.header != "" {
				req.Header.Set(refreshTokenHeader, tc.header)
			}

			gotToken, gotSrc := extractRefreshToken(newAuthTestContext(req), tc.body)
			if gotToken != tc.wantToken || gotSrc != tc.wantSrc {
				t.Fatalf("extractRefreshToken() = (%q, %d), want (%q, %d)",
					gotToken, gotSrc, tc.wantToken, tc.wantSrc)
			}
		})
	}
}

// TestIsNonBrowserClient 验证"无 Origin ⇒ 原生客户端"判定。
func TestIsNonBrowserClient(t *testing.T) {
	native := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	if !isNonBrowserClient(newAuthTestContext(native)) {
		t.Fatal("无 Origin 头应判定为原生客户端")
	}

	browser := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	browser.Header.Set("Origin", "http://localhost:5173")
	if isNonBrowserClient(newAuthTestContext(browser)) {
		t.Fatal("带 Origin 头应判定为浏览器,不下发响应体 refreshToken")
	}
}

// TestSessionRespData 验证 refreshToken 仅在原生通道下发,accessToken 恒在。
func TestSessionRespData(t *testing.T) {
	result := &service.LoginResult{
		AccessToken:  "at",
		RefreshToken: "rt",
		User:         &models.User{ID: 1, Username: "alice"},
	}

	withRefresh := sessionRespData(result, true)
	if withRefresh["refreshToken"] != "rt" {
		t.Fatalf("includeRefresh=true 应含 refreshToken,实际: %v", withRefresh)
	}
	if withRefresh["accessToken"] != "at" {
		t.Fatalf("缺少 accessToken: %v", withRefresh)
	}

	noRefresh := sessionRespData(result, false)
	if _, ok := noRefresh["refreshToken"]; ok {
		t.Fatalf("includeRefresh=false 不应含 refreshToken,实际: %v", noRefresh)
	}
	if noRefresh["accessToken"] != "at" {
		t.Fatalf("缺少 accessToken: %v", noRefresh)
	}
}
