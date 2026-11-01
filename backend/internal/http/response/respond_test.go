package response

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// setUserACLReq 故意用带名字的类型:gin 的绑定错误原文会包含这个类型名,
// 用来验证"内部结构体名没有出现在响应体里"这条断言确实有效(而不是因为
// 匿名结构体恰好没名字才通过)。
type setUserACLReq struct {
	Perm int16 `json:"perm"`
}

// RESP-001: 畸形请求体 → 400 + 通用文案,且不泄露内部细节。
//
// 覆盖 K13 的修复:此前各 handler 直接把 err.Error() 放进响应体,gin 的绑定
// 错误原文形如
//
//	json: cannot unmarshal string into Go struct field setUserACLReq.perm of type int16
//
// 会把 Go 结构体名、字段名与字段类型交给调用方;登录/注册这类未鉴权端点等于
// 把服务端请求结构定义免费送给匿名来访者。
func TestBindJSON_RejectsMalformedBody(t *testing.T) {
	gin.SetMode(gin.TestMode)
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/files/acl/user",
		strings.NewReader(`{"perm": "not-a-number"}`))
	c.Request.Header.Set("Content-Type", "application/json")

	var dst setUserACLReq
	err := BindJSON(c, &dst)
	if err == nil {
		t.Fatal("畸形请求体应返回错误")
	}

	// 反向自检:确认 gin 的原文里**确实**含有下面要断言"不得泄露"的字符串。
	// 少了这段,万一 gin 换了错误格式,上面那组断言会变成永远通过的空断言。
	if !strings.Contains(err.Error(), "cannot unmarshal") ||
		!strings.Contains(err.Error(), "setUserACLReq") {
		t.Fatalf("绑定错误原文格式已变,本用例的泄露断言需要同步更新: %v", err)
	}

	if w.Code != http.StatusBadRequest {
		t.Errorf("status: got %d, want %d", w.Code, http.StatusBadRequest)
	}

	body := w.Body.String()
	const generic = "请求参数格式有误"
	if !strings.Contains(body, generic) {
		t.Errorf("响应体应包含通用文案 %q,实际: %s", generic, body)
	}

	// 关键断言:内部细节不得出现在响应体里。
	for _, leak := range []string{
		"cannot unmarshal", // encoding/json 的错误原文
		"setUserACLReq",    // 内部结构体名
		"int16",            // 字段类型
		"Go struct field",
	} {
		if strings.Contains(body, leak) {
			t.Errorf("响应体泄露内部细节 %q: %s", leak, body)
		}
	}
}

// RESP-002: 合法请求体 → 绑定成功且不写响应(调用方继续正常流程)。
func TestBindJSON_AcceptsValidBody(t *testing.T) {
	gin.SetMode(gin.TestMode)
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/files/acl/user",
		strings.NewReader(`{"perm": 3}`))
	c.Request.Header.Set("Content-Type", "application/json")

	var dst setUserACLReq
	if err := BindJSON(c, &dst); err != nil {
		t.Fatalf("合法请求体不应报错: %v", err)
	}
	if dst.Perm != 3 {
		t.Errorf("Perm: got %d, want 3", dst.Perm)
	}
	if w.Body.Len() != 0 {
		t.Errorf("绑定成功时不应写入响应体,实际写了 %q", w.Body.String())
	}
}

// RESP-003: 业务错误码 → HTTP 状态映射全表回归。
//
// HTTPStatus() 是「统一错误信封」的唯一状态来源，但此前没有任何测试覆盖它：
// 新增错误码漏映射会走 default → 500 + Warn，客户端按业务码分支时不会被发现。
// 本用例同时做反向自检：一旦 error.go 新增常量而本表忘记补，用例直接失败。
func TestHTTPStatus_MappingTable(t *testing.T) {
	cases := []struct {
		code int
		want int
	}{
		// 认证类 1000-1999
		{ErrCodeUnauthorized, http.StatusUnauthorized},
		{ErrCodeTokenExpired, http.StatusUnauthorized},
		{ErrCodeAccountDisabled, http.StatusUnauthorized},
		{ErrCodeTokenRevoked, http.StatusUnauthorized},
		{ErrCodeInvalidCredentials, http.StatusUnauthorized},
		{ErrCodeOAuthStateInvalid, http.StatusUnauthorized},
		{ErrCodeOAuthTokenExchange, http.StatusUnauthorized},
		{ErrCodeOAuthUserInfoFailed, http.StatusUnauthorized},
		{ErrCodeOAuthUserNotAllowed, http.StatusForbidden},
		{ErrCodeOAuthIdentityBound, http.StatusConflict},
		{ErrCodeOrgSyncFailed, http.StatusBadGateway},
		{ErrCodeOrgSyncRunning, http.StatusConflict},
		{ErrCodeAccountFrozen, http.StatusUnauthorized},
		{ErrCodeCleanupRunning, http.StatusConflict},
		// 权限类 2000-2999
		{ErrCodeNoPermission, http.StatusForbidden},
		{ErrCodeQuotaExceeded, http.StatusForbidden},
		{ErrCodeShareNeedPass, http.StatusForbidden},
		{ErrCodeSharePassWrong, http.StatusForbidden},
		// 资源类 3000-3999
		{ErrCodeNotFound, http.StatusNotFound},
		{ErrCodeAlreadyExists, http.StatusConflict},
		{ErrCodeShareExpired, http.StatusGone},
		{ErrCodeShareExhausted, http.StatusGone},
		{ErrCodeFileConflict, http.StatusConflict},
		// 参数类 4000-4999
		{ErrCodeParamMissing, http.StatusBadRequest},
		{ErrCodeParamInvalid, http.StatusBadRequest},
		{ErrCodeFileTooLarge, http.StatusBadRequest},
		{ErrCodeNotTextFile, http.StatusBadRequest},
		{ErrCodeTooManyRequests, http.StatusTooManyRequests},
		{ErrCodeRateLimited, http.StatusTooManyRequests},
		{ErrCodeMissingWriteBase, http.StatusBadRequest},
		// 服务端 5000-5999
		{ErrCodeStorageWriteFail, http.StatusInternalServerError},
		{ErrCodeHashMismatch, http.StatusInternalServerError},
		{ErrCodeDatabaseError, http.StatusInternalServerError},
		{ErrCodeMaintenanceDisabled, http.StatusNotImplemented},
		// office 协作服务 5020-5029
		{ErrCodeOfficeNotConfigured, http.StatusServiceUnavailable},
		{ErrCodeOfficeAuthFailed, http.StatusUnauthorized},
		// daemon 代理 5030-5039
		{ErrCodeDaemonNotConfigured, http.StatusServiceUnavailable},
		{ErrCodeDaemonUnavailable, http.StatusBadGateway},
	}

	// 反向自检：把 error.go 中登记的全部常量列一遍，数量/内容必须与 cases 对齐。
	declared := []int{
		ErrCodeUnauthorized, ErrCodeTokenExpired, ErrCodeTokenRevoked,
		ErrCodeAccountDisabled, ErrCodeInvalidCredentials, ErrCodeOAuthStateInvalid,
		ErrCodeOAuthTokenExchange, ErrCodeOAuthUserInfoFailed, ErrCodeOAuthUserNotAllowed,
		ErrCodeOAuthIdentityBound, ErrCodeOrgSyncFailed, ErrCodeOrgSyncRunning,
		ErrCodeAccountFrozen, ErrCodeCleanupRunning,
		ErrCodeNoPermission, ErrCodeQuotaExceeded, ErrCodeShareNeedPass, ErrCodeSharePassWrong,
		ErrCodeNotFound, ErrCodeAlreadyExists, ErrCodeShareExpired, ErrCodeShareExhausted,
		ErrCodeFileConflict,
		ErrCodeParamMissing, ErrCodeParamInvalid, ErrCodeFileTooLarge, ErrCodeNotTextFile,
		ErrCodeTooManyRequests, ErrCodeRateLimited, ErrCodeMissingWriteBase,
		ErrCodeStorageWriteFail, ErrCodeHashMismatch, ErrCodeDatabaseError,
		ErrCodeMaintenanceDisabled,
		ErrCodeOfficeNotConfigured, ErrCodeOfficeAuthFailed,
		ErrCodeDaemonNotConfigured, ErrCodeDaemonUnavailable,
	}
	if len(declared) != len(cases) {
		t.Fatalf("error.go 常量数(%d)与映射用例数(%d)不一致，新增错误码必须同步补映射用例",
			len(declared), len(cases))
	}
	seen := make(map[int]bool, len(cases))
	for _, tc := range cases {
		if seen[tc.code] {
			t.Fatalf("映射用例中错误码 %d 重复", tc.code)
		}
		seen[tc.code] = true
		if got := HTTPStatus(tc.code); got != tc.want {
			t.Errorf("HTTPStatus(%d): got %d, want %d", tc.code, got, tc.want)
		}
	}
	for _, code := range declared {
		if !seen[code] {
			t.Errorf("错误码 %d 已在 error.go 声明但缺少映射用例", code)
		}
	}

	// 未映射码必须 fail-closed 回退 500（并记 Warn），不能静默变成 2xx。
	if got := HTTPStatus(9999); got != http.StatusInternalServerError {
		t.Errorf("HTTPStatus(未知码): got %d, want 500", got)
	}
	// 4290 已登记为 ErrCodeRateLimited，限流响应必须保持 HTTP 429。
	if got := HTTPStatus(ErrCodeRateLimited); got != http.StatusTooManyRequests {
		t.Errorf("HTTPStatus(4290): got %d, want 429", got)
	}
}
