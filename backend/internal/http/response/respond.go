// Package response 的统一错误响应助手。
//
// respond.go 提供 RespondError:handler 层唯一正确的错误出口。
//   - *ApiError:按业务错误码映射 HTTP 状态码并透传业务文案;
//   - 其它内部错误:详情只写日志,对外返回通用文案,防止泄露
//     数据库/存储/文件系统等内部实现信息。
package response

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
	"gorm.io/gorm"

	"scloud/internal/pkg/logger"
)

// RespondError 统一错误响应助手。
//
// 规则:
//   - err 为 *ApiError → 按错误码返回对应 HTTP 状态码与业务文案;
//   - err 链路中含 gorm.ErrRecordNotFound → 404「文件/目录不存在」;
//   - 其它错误(包装错误、原生 DB/存储错误)→ 全量写日志,
//     对外仅返回 500 + 通用文案"服务器内部错误"。
//
// 第二条是本次新增:此前只识别 *ApiError,于是任何直接调用 repository 方法并
// 把裸错误透传给本函数的 handler,在"资源不存在"时都会返回 500。
// 实测 20 个端点中有 19 个在各自 handler 内做了转换(正确返回 404),
// 仅 POST /files/collab-session 一处漏掉 —— 传不存在的路径会返回
// HTTP 500「服务器内部错误」。放在这里统一兜底,可以一次性覆盖所有
// 现在与将来直连 repository 的调用点,而不是逐个补判。
//
// 各 handler 的 handleXxxError 均应委托到本函数,禁止再把 err.Error()
// 直接放进响应体。
func RespondError(c *gin.Context, err error) {
	var apiErr *ApiError
	if errors.As(err, &apiErr) {
		c.JSON(HTTPStatus(apiErr.Code), Fail(apiErr.Code, apiErr.Message))
		return
	}
	// "记录不存在"属于客户端错误(资源不存在),不是服务端故障。
	// 注意用 errors.Is 而非 ==:错误通常被 fmt.Errorf("%w") 层层包装。
	if errors.Is(err, gorm.ErrRecordNotFound) {
		c.JSON(http.StatusNotFound, Fail(ErrCodeNotFound, ErrNotFound.Message))
		return
	}
	// 内部错误详情只写日志,不外泄
	logger.Warn("http: internal error", zap.Error(err))
	c.JSON(http.StatusInternalServerError, Fail(ErrCodeDatabaseError, "服务器内部错误"))
}

// RespondParamError 把查询参数绑定/解析错误统一收口为 400 + 4002 通用文案。
//
// 与 BindJSON 同源:gin 的绑定错误原文会带 Go 结构体名、字段名与字段类型,
// 解析函数的错误也可能带内部路径,两者都不该交给调用方。原文只写日志。
func RespondParamError(c *gin.Context, err error) {
	logger.Warn("http: invalid request parameter",
		zap.String("route", c.FullPath()),
		zap.String("method", c.Request.Method),
		zap.Error(err))
	c.JSON(http.StatusBadRequest, Fail(ErrCodeParamInvalid, "请求参数格式有误"))
}

// BindJSON 绑定并校验 JSON 请求体。失败时已写入 400 响应,调用方只需 return。
//
// 用法(替代此前散落各处的四行样板):
//
//	if err := response.BindJSON(c, &req); err != nil {
//	    return
//	}
//
// 为什么不能把 err.Error() 放进响应体:gin 的绑定错误来自 encoding/json 与
// validator,原文形如
//
//	json: cannot unmarshal string into Go struct field setUserACLReq.perm of type int16
//	Key: 'req.Username' Error:Field validation for 'Username' failed on the 'required' tag
//
// 等于把内部 Go 结构体名、字段名与字段类型直接交给调用方。登录、注册、忘记密码
// 这类**未鉴权**端点尤其不该这么做 —— 匿名来访者可以零成本枚举出服务端的
// 请求结构体定义,这是排查越权/注入时很有价值的一手信息。
//
// 详情改走日志(排障依然可见),对外只给一句通用文案。HTTP 状态码与业务错误码
// 都与旧行为一致(400 + ErrCodeParamInvalid),调用方无需改动其它逻辑。
func BindJSON(c *gin.Context, obj any) error {
	if err := c.ShouldBindJSON(obj); err != nil {
		logger.Warn("http: bind json failed",
			zap.String("route", c.FullPath()),
			zap.String("method", c.Request.Method),
			zap.Error(err))
		c.JSON(http.StatusBadRequest, Fail(ErrCodeParamInvalid, "请求参数格式有误"))
		return err
	}
	return nil
}
