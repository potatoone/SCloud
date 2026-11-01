// Package request 定义 HTTP 请求 DTO,带 Gin binding 验证标签。
// 字段与 API 文档(docs/api/README.md)严格对应。
package request

import "time"

// ListReq 列目录请求。
// GET /files?path=&page=&pageSize=&sort=&dir=&view=&showHidden=
type ListReq struct {
	Path       string `form:"path" binding:"required"`                     // 目录路径
	Page       int    `form:"page,default=1" binding:"min=1"`              // 页码,从 1 开始
	PageSize   int    `form:"pageSize,default=50" binding:"min=1,max=500"` // 每页条数
	Sort       string `form:"sort,default=name"`                           // 排序:name / size / time
	Dir        string `form:"dir,default=asc"`                             // 排序方向:asc / desc
	View       string `form:"view,default=list"`                           // 视图:list / grid
	ShowHidden bool   `form:"showHidden"`                                  // 是否显示隐藏文件
}

// TrashListReq 回收站列表请求(不需要 path，按用户查询)。
// GET /trash?page=&pageSize=
type TrashListReq struct {
	Page     int    `form:"page,default=1" binding:"min=1"`
	PageSize int    `form:"pageSize,default=50" binding:"min=1,max=500"`
	Sort     string `form:"sort,default=updatedAt"`
}

// MkdirReq 新建目录请求。
// POST /files/mkdir
type MkdirReq struct {
	Path string `json:"path" binding:"required"`               // 父目录路径
	Name string `json:"name" binding:"required,min=1,max=255"` // 目录名
}

// RenameReq 重命名请求。
// POST /files/rename
type RenameReq struct {
	Path string `json:"path" binding:"required"`               // 原路径
	Name string `json:"name" binding:"required,min=1,max=255"` // 新名称
}

// 批量端点(复制/移动/删除/压缩)会对每条路径逐一做权限计算、配额校验与存储 IO。
// 不设上限时,一次请求贴 10 万条路径就能把事务与连接池压满,构成低成本 DoS,
// 因此下列切片字段统一加 max=1000 上限(binding tag 只能是字面量,无法复用常量)。

// CopyReq 复制请求。
// POST /files/copy
type CopyReq struct {
	SrcPaths []string `json:"srcPaths" binding:"required,min=1,max=1000,dive,required"` // 源路径列表
	DstPath  string   `json:"dstPath" binding:"required"`                               // 目标目录路径
}

// MoveReq 移动请求。
// POST /files/move
type MoveReq struct {
	SrcPaths []string `json:"srcPaths" binding:"required,min=1,max=1000,dive,required"` // 源路径列表
	DstPath  string   `json:"dstPath" binding:"required"`                               // 目标目录路径
}

// DeleteReq 删除请求(进回收站)。
// POST /files/delete
type DeleteReq struct {
	Paths []string `json:"paths" binding:"required,min=1,max=1000,dive,required"` // 要删除的路径列表
}

// ZipReq 压缩请求。
// POST /files/zip
type ZipReq struct {
	Paths   []string `json:"paths" binding:"required,min=1,max=1000,dive,required"` // 要压缩的路径列表
	DstName string   `json:"dstName" binding:"required,min=1,max=255"`              // 压缩包文件名
}

// UnzipReq 解压请求。
// POST /files/unzip
type UnzipReq struct {
	Path    string `json:"path" binding:"required"` // 压缩文件路径
	DstPath string `json:"dstPath"`                 // 解压目标目录(为空时解压到 zip 所在目录)
}

// ContentPutReq 保存文本内容请求(带乐观锁冲突检测)。
// PUT /files/content
type ContentPutReq struct {
	Path          string    `json:"path" binding:"required"`          // 文件路径
	Content       string    `json:"content"`                          // 文本内容(可为空)
	BaseUpdatedAt time.Time `json:"baseUpdatedAt" binding:"required"` // 基准更新时间,用于冲突检测
}
