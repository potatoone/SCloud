package pagination

import (
	"testing"
)

// PAGE-001: 零值填充默认
func TestNormalize_DefaultValues(t *testing.T) {
	p := Params{Page: 0, PageSize: 0}
	p.Normalize()
	if p.Page != DefaultPage {
		t.Errorf("Page: got %d, want %d", p.Page, DefaultPage)
	}
	if p.PageSize != DefaultPageSize {
		t.Errorf("PageSize: got %d, want %d", p.PageSize, DefaultPageSize)
	}
}

// PAGE-002: 负值修正
func TestNormalize_NegativeValues(t *testing.T) {
	p := Params{Page: -5, PageSize: -10}
	p.Normalize()
	if p.Page != DefaultPage {
		t.Errorf("Page: got %d, want %d", p.Page, DefaultPage)
	}
	if p.PageSize != DefaultPageSize {
		t.Errorf("PageSize: got %d, want %d", p.PageSize, DefaultPageSize)
	}
}

// PAGE-003: 超限 pageSize 截断
func TestNormalize_MaxPageSize(t *testing.T) {
	p := Params{Page: 1, PageSize: 1000}
	p.Normalize()
	if p.PageSize != MaxPageSize {
		t.Errorf("PageSize: got %d, want %d", p.PageSize, MaxPageSize)
	}
}

// PAGE-004: 第一页 OFFSET
func TestOffset_FirstPage(t *testing.T) {
	p := Params{Page: 1, PageSize: 20}
	if got := p.Offset(); got != 0 {
		t.Errorf("Offset: got %d, want 0", got)
	}
}

// PAGE-005: 第三页 OFFSET
func TestOffset_ThirdPage(t *testing.T) {
	p := Params{Page: 3, PageSize: 20}
	if got := p.Offset(); got != 40 {
		t.Errorf("Offset: got %d, want 40", got)
	}
}

// PAGE-006: 正常 LIMIT
func TestLimit_Normal(t *testing.T) {
	p := Params{PageSize: 30}
	if got := p.Limit(); got != 30 {
		t.Errorf("Limit: got %d, want 30", got)
	}
}

// PAGE-007: 零值 LIMIT
func TestLimit_Zero(t *testing.T) {
	p := Params{PageSize: 0}
	if got := p.Limit(); got != DefaultPageSize {
		t.Errorf("Limit: got %d, want %d (default)", got, DefaultPageSize)
	}
}

// PAGE-008: 整除
func TestTotalPages_ExactDivision(t *testing.T) {
	p := Params{PageSize: 20}
	if got := p.TotalPages(100); got != 5 {
		t.Errorf("TotalPages(100): got %d, want 5", got)
	}
}

// PAGE-009: 非整除
func TestTotalPages_Remainder(t *testing.T) {
	p := Params{PageSize: 20}
	if got := p.TotalPages(101); got != 6 {
		t.Errorf("TotalPages(101): got %d, want 6", got)
	}
}

// PAGE-010: 有下一页
func TestHasNext_True(t *testing.T) {
	p := Params{Page: 1, PageSize: 20}
	if !p.HasNext(100) {
		t.Error("HasNext(100) should be true")
	}
}

// PAGE-011: 无下一页
func TestHasNext_False(t *testing.T) {
	p := Params{Page: 5, PageSize: 20}
	if p.HasNext(100) {
		t.Error("HasNext(100) should be false on last page")
	}
}

// PAGE-012: 有上一页
func TestHasPrev_True(t *testing.T) {
	p := Params{Page: 3}
	if !p.HasPrev() {
		t.Error("HasPrev should be true for page 3")
	}
}

// PAGE-013: 无上一页
func TestHasPrev_False(t *testing.T) {
	p := Params{Page: 1}
	if p.HasPrev() {
		t.Error("HasPrev should be false for page 1")
	}
}

// PAGE-014: 结果构造
func TestNewResult_Fields(t *testing.T) {
	items := []int{1, 2}
	p := Params{Page: 1, PageSize: 20}
	r := NewResult(items, 100, p)
	if r.Page != 1 {
		t.Errorf("Page: got %d, want 1", r.Page)
	}
	if r.PageSize != 20 {
		t.Errorf("PageSize: got %d, want 20", r.PageSize)
	}
	if r.Total != 100 {
		t.Errorf("Total: got %d, want 100", r.Total)
	}
	if len(r.Items) != 2 {
		t.Errorf("Items len: got %d, want 2", len(r.Items))
	}
}

// PAGE-015: 空结果
func TestNewEmptyResult(t *testing.T) {
	p := Params{Page: 1, PageSize: 50}
	r := NewEmptyResult[int](p)
	if len(r.Items) != 0 {
		t.Errorf("Items len: got %d, want 0", len(r.Items))
	}
	if r.Total != 0 {
		t.Errorf("Total: got %d, want 0", r.Total)
	}
}
