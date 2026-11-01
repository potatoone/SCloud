// Package pagination 提供分页参数规范化与结果封装。
// 分页约定:page 从 1 开始,pageSize 默认 50、最大 500,
// 与 OpenAPI 文档(PageParam / PageSizeParam)及 repository.ListOptions 保持一致。
package pagination

// 分页常量,与 OpenAPI 文档对齐。
const (
	// DefaultPage 默认页码。
	DefaultPage = 1
	// DefaultPageSize 默认每页条数。
	DefaultPageSize = 50
	// MaxPageSize 每页最大条数。
	MaxPageSize = 500
)

// Params 分页请求参数。
type Params struct {
	Page     int `json:"page" form:"page"`         // 页码,从 1 开始
	PageSize int `json:"pageSize" form:"pageSize"` // 每页条数
}

// Normalize 规范化分页参数,确保在有效范围内。
// Page < 1 → DefaultPage;PageSize < 1 → DefaultPageSize;PageSize > Max → MaxPageSize。
func (p *Params) Normalize() {
	if p.Page < 1 {
		p.Page = DefaultPage
	}
	if p.PageSize < 1 {
		p.PageSize = DefaultPageSize
	}
	if p.PageSize > MaxPageSize {
		p.PageSize = MaxPageSize
	}
}

// Offset 返回数据库查询的 OFFSET 值:(page - 1) * pageSize。
func (p *Params) Offset() int {
	if p.Page < 1 {
		p.Page = DefaultPage
	}
	return (p.Page - 1) * p.PageSize
}

// Limit 返回数据库查询的 LIMIT 值。
func (p *Params) Limit() int {
	if p.PageSize < 1 {
		return DefaultPageSize
	}
	if p.PageSize > MaxPageSize {
		return MaxPageSize
	}
	return p.PageSize
}

// TotalPages 根据总条数计算总页数。
func (p *Params) TotalPages(total int64) int {
	if p.PageSize <= 0 {
		return 0
	}
	return int((total + int64(p.PageSize) - 1) / int64(p.PageSize))
}

// HasNext 是否有下一页。
func (p *Params) HasNext(total int64) bool {
	return int64(p.Page) < int64(p.TotalPages(total))
}

// HasPrev 是否有上一页。
func (p *Params) HasPrev() bool {
	return p.Page > 1
}

// Result 泛型分页结果,可直接作为 API 响应的 data 部分。
type Result[T any] struct {
	Items    []T   `json:"items"`
	Total    int64 `json:"total"`
	Page     int   `json:"page"`
	PageSize int   `json:"pageSize"`
}

// NewResult 构造分页结果。
// items 为当前页数据,total 为总条数,p 为规范化后的分页参数。
func NewResult[T any](items []T, total int64, p Params) *Result[T] {
	return &Result[T]{
		Items:    items,
		Total:    total,
		Page:     p.Page,
		PageSize: p.PageSize,
	}
}

// NewEmptyResult 返回空分页结果(无数据时使用)。
func NewEmptyResult[T any](p Params) *Result[T] {
	return &Result[T]{
		Items:    []T{},
		Total:    0,
		Page:     p.Page,
		PageSize: p.PageSize,
	}
}
