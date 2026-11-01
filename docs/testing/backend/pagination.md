# pkg/pagination — 分页参数

> 源文件：`internal/pkg/pagination/paginate.go`  
> 优先级：**P1**

---

## paginate_test.go

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| PAGE-001 | `TestNormalize_DefaultValues` | 零值填充默认 | Page=0, PageSize=0 | Page=1, PageSize=50 |
| PAGE-002 | `TestNormalize_NegativeValues` | 负值修正 | Page=-5, PageSize=-10 | Page=1, PageSize=50 |
| PAGE-003 | `TestNormalize_MaxPageSize` | 超限 pageSize 截断 | PageSize=1000 | PageSize=500 |
| PAGE-004 | `TestOffset_FirstPage` | 第一页 OFFSET | Page=1, PageSize=20 | Offset=0 |
| PAGE-005 | `TestOffset_ThirdPage` | 第三页 OFFSET | Page=3, PageSize=20 | Offset=40 |
| PAGE-006 | `TestLimit_Normal` | 正常 LIMIT | PageSize=30 | Limit=30 |
| PAGE-007 | `TestLimit_Zero` | 零值 LIMIT | PageSize=0 | Limit=50（默认） |
| PAGE-008 | `TestTotalPages_ExactDivision` | 整除 | total=100, pageSize=20 | TotalPages=5 |
| PAGE-009 | `TestTotalPages_Remainder` | 非整除 | total=101, pageSize=20 | TotalPages=6 |
| PAGE-010 | `TestHasNext_True` | 有下一页 | Page=1, total=100, PageSize=20 | true |
| PAGE-011 | `TestHasNext_False` | 无下一页 | Page=5, total=100, PageSize=20 | false |
| PAGE-012 | `TestHasPrev_True` | 有上一页 | Page=3 | true |
| PAGE-013 | `TestHasPrev_False` | 无上一页 | Page=1 | false |
| PAGE-014 | `TestNewResult_Fields` | 结果构造 | items=[1,2], total=100, p={1,20} | Page=1, PageSize=20, Total=100 |
| PAGE-015 | `TestNewEmptyResult` | 空结果 | p={1,50} | Items=[], Total=0 |
