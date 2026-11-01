package indexer

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"scloud/internal/pkg/logger"

	"go.uber.org/zap"
)

// MeilisearchEngine Meilisearch 索引引擎实现。
type MeilisearchEngine struct {
	baseURL   string
	apiKey    string
	indexName string
	client    *http.Client
}

// NewMeilisearchEngine 创建 Meilisearch 引擎。
func NewMeilisearchEngine(baseURL, apiKey, indexName string) *MeilisearchEngine {
	return &MeilisearchEngine{
		baseURL:   baseURL,
		apiKey:    apiKey,
		indexName: indexName,
		client:    &http.Client{Timeout: 30 * time.Second},
	}
}

// validFilterToken 校验将进入 Meilisearch 过滤表达式的枚举值:
// 只允许字母/数字/下划线/连字符,长度 1..32。
// 过滤表达式是字符串拼接(见 Search 中的 fmt.Sprintf("%q")),
// 虽然 %q 负责转义,但白名单能防止未来转义规则变化时出现过滤器越界。
func validFilterToken(s string) bool {
	if len(s) == 0 || len(s) > 32 {
		return false
	}
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z',
			r >= 'A' && r <= 'Z',
			r >= '0' && r <= '9',
			r == '_', r == '-':
		default:
			return false
		}
	}
	return true
}

func (e *MeilisearchEngine) Name() string { return "meilisearch" }

// Health 探测 Meilisearch 可达性,供 indexer 自身 /health 上报真实就绪状态。
// 避免 Meilisearch 宕机但 /health 仍返回 200 的误报(被主进程 monitor 误判在线)。
func (e *MeilisearchEngine) Health(ctx context.Context) error {
	_, status, err := e.doRequest(ctx, http.MethodGet, "/health", nil)
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return fmt.Errorf("meilisearch health: status %d", status)
	}
	return nil
}

// SettingsEnsurer 可选接口:引擎支持在启动时声明索引设置。
type SettingsEnsurer interface {
	EnsureSettings(ctx context.Context) error
}

// filterableAttributes 需要声明为可过滤的文档属性。
// ownerId/groupIds/userIds:权限过滤;type/ext:类别过滤;
// size/updatedAt:大小与更新时间范围过滤。
var filterableAttributes = []string{
	"ownerId", "groupIds", "userIds", "type", "ext", "size", "updatedAt",
}

// EnsureSettings 确保索引存在、主键与可过滤属性已声明。
//
// Meilisearch 默认**拒绝**对未声明为 filterable 的属性过滤(报
// "Attribute `ownerId` is not filterable")—— 不声明的话 Search 里的
// 整条过滤链路(权限/类型/大小/时间)在运行期全部失败,等于过滤从未生效。
// 设置更新是异步任务(接口返回 202 + taskUid):启动后的头几秒内搜索可能
// 仍报 not filterable,由主进程的熔断降级到 PgSearcher 兜底,数秒后自愈,
// 故此处不轮询任务完成。
func (e *MeilisearchEngine) EnsureSettings(ctx context.Context) error {
	// 1. 索引不存在则创建(primaryKey=id);已存在返回 409,视为正常。
	_, status, err := e.doRequest(ctx, http.MethodPost, "/indexes", map[string]string{
		"uid":        e.indexName,
		"primaryKey": "id",
	})
	if err != nil {
		return fmt.Errorf("meilisearch ensure index: %w", err)
	}
	if status >= 400 && status != http.StatusConflict {
		return fmt.Errorf("meilisearch ensure index: status %d", status)
	}

	// 2. 声明 filterable attributes(整体替换式设置,固定列表全量下发)。
	path := fmt.Sprintf("/indexes/%s/settings/filterable-attributes", e.indexName)
	_, status, err = e.doRequest(ctx, http.MethodPut, path, filterableAttributes)
	if err != nil {
		return fmt.Errorf("meilisearch ensure settings: %w", err)
	}
	if status >= 400 {
		return fmt.Errorf("meilisearch ensure settings: status %d", status)
	}
	logger.Info("meilisearch index settings ensured",
		zap.String("index", e.indexName),
		zap.Strings("filterable", filterableAttributes))
	return nil
}

func (e *MeilisearchEngine) doRequest(ctx context.Context, method, path string, body any) ([]byte, int, error) {
	var bodyReader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, 0, err
		}
		bodyReader = bytes.NewReader(data)
	}

	req, err := http.NewRequestWithContext(ctx, method, e.baseURL+path, bodyReader)
	if err != nil {
		return nil, 0, err
	}
	if e.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+e.apiKey)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := e.client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	respBody, _ := io.ReadAll(resp.Body)
	return respBody, resp.StatusCode, nil
}

func (e *MeilisearchEngine) BatchUpsert(ctx context.Context, docs []IndexDoc) error {
	path := fmt.Sprintf("/indexes/%s/documents?primaryKey=id", e.indexName)
	_, status, err := e.doRequest(ctx, "POST", path, docs)
	if err != nil {
		return err
	}
	if status >= 400 {
		return fmt.Errorf("meilisearch batch upsert: status %d", status)
	}
	logger.Info("meilisearch batch upsert", zap.Int("docs", len(docs)))
	return nil
}

func (e *MeilisearchEngine) Delete(ctx context.Context, id string) error {
	path := fmt.Sprintf("/indexes/%s/documents/%s", e.indexName, id)
	_, status, err := e.doRequest(ctx, "DELETE", path, nil)
	if err != nil {
		return err
	}
	if status >= 400 {
		return fmt.Errorf("meilisearch delete: status %d", status)
	}
	return nil
}

// BatchDelete 批量删除文档(POST /indexes/<uid>/documents/delete-batch,body 为 id 数组)。
// 删除目录子树会产生成百上千条删除,逐条请求会把一轮增量同步拖成分钟级。
func (e *MeilisearchEngine) BatchDelete(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	path := fmt.Sprintf("/indexes/%s/documents/delete-batch", e.indexName)
	_, status, err := e.doRequest(ctx, "POST", path, ids)
	if err != nil {
		return fmt.Errorf("meilisearch batch delete: %w", err)
	}
	if status >= 400 {
		return fmt.Errorf("meilisearch batch delete: status %d", status)
	}
	logger.Info("meilisearch batch delete", zap.Int("docs", len(ids)))
	return nil
}

// ClearAll 清空索引全部文档(DELETE /indexes/<uid>/documents 全删接口)。
// 索引不存在(404)视为已清空;其他失败返回错误,不吞错。
func (e *MeilisearchEngine) ClearAll(ctx context.Context) error {
	path := fmt.Sprintf("/indexes/%s/documents", e.indexName)
	_, status, err := e.doRequest(ctx, "DELETE", path, nil)
	if err != nil {
		return fmt.Errorf("meilisearch clear all: %w", err)
	}
	if status == http.StatusNotFound {
		// 索引不存在,无需清理
		return nil
	}
	if status >= 400 {
		return fmt.Errorf("meilisearch clear all: status %d", status)
	}
	logger.Info("meilisearch clear all", zap.String("index", e.indexName))
	return nil
}

func (e *MeilisearchEngine) Search(ctx context.Context, req SearchReq) (*SearchResult, error) {
	page := req.Page
	if page <= 0 {
		page = 1
	}
	pageSize := req.PageSize
	if pageSize <= 0 {
		pageSize = 20
	}

	body := map[string]any{
		"q":      req.Query,
		"limit":  pageSize,
		"offset": (page - 1) * pageSize,
	}

	// 过滤条件
	// Meilisearch 顶层过滤器为数组时各元素 AND,嵌套数组内部 OR。
	var filters []any
	if req.Type != "" {
		if !validFilterToken(req.Type) {
			return nil, fmt.Errorf("meilisearch search: invalid type %q", req.Type)
		}
		filters = append(filters, fmt.Sprintf("type = %q", req.Type))
	}
	if req.Ext != "" {
		// ext 允许带前导点(如 ".pdf"),去掉后再校验。
		if !validFilterToken(strings.TrimPrefix(req.Ext, ".")) {
			return nil, fmt.Errorf("meilisearch search: invalid ext %q", req.Ext)
		}
		filters = append(filters, fmt.Sprintf("ext = %q", req.Ext))
	}
	if req.MinSize > 0 {
		filters = append(filters, fmt.Sprintf("size >= %d", req.MinSize))
	}
	if req.MaxSize > 0 {
		filters = append(filters, fmt.Sprintf("size <= %d", req.MaxSize))
	}
	// 更新时间范围:文档侧是定长 RFC3339(UTC)字符串,字典序即时间序。
	for _, bound := range []struct{ op, raw string }{{">=", req.From}, {"<=", req.To}} {
		if bound.raw == "" {
			continue
		}
		t, err := time.Parse(time.RFC3339, bound.raw)
		if err != nil {
			return nil, fmt.Errorf("meilisearch search: invalid time %q: %w", bound.raw, err)
		}
		filters = append(filters, fmt.Sprintf("updatedAt %s %q", bound.op, t.Format(time.RFC3339)))
	}
	// 权限范围:ownerId = me OR (groupIds ∪ userIds 任意命中)。
	// 嵌套数组 ["ownerId = X", ["groupIds = 1", ..., "userIds = 9"]]。
	if req.OwnerID > 0 {
		scope := []any{fmt.Sprintf("ownerId = %d", req.OwnerID)}
		alt := make([]string, 0, len(req.GroupIDs)+len(req.UserIDs))
		for _, gid := range req.GroupIDs {
			alt = append(alt, fmt.Sprintf("groupIds = %d", gid))
		}
		for _, uid := range req.UserIDs {
			alt = append(alt, fmt.Sprintf("userIds = %d", uid))
		}
		if len(alt) > 0 {
			scope = append(scope, alt)
		}
		filters = append(filters, scope)
	}
	if len(filters) > 0 {
		body["filter"] = filters
	}

	path := fmt.Sprintf("/indexes/%s/search", e.indexName)
	respBody, status, err := e.doRequest(ctx, "POST", path, body)
	if err != nil {
		return nil, err
	}
	if status >= 400 {
		return nil, fmt.Errorf("meilisearch search: status %d", status)
	}

	// 解析响应
	var msResp struct {
		Hits  []IndexDoc `json:"hits"`
		Total int64      `json:"estimatedTotalHits"`
	}
	if err := json.Unmarshal(respBody, &msResp); err != nil {
		return nil, fmt.Errorf("meilisearch parse response: %w", err)
	}

	items := make([]SearchItem, len(msResp.Hits))
	for i, hit := range msResp.Hits {
		items[i] = SearchItem{
			ID: hit.ID, Name: hit.Name, Path: hit.Path,
			Type: hit.Type, Size: hit.Size, OwnerName: hit.OwnerName,
			UpdatedAt: hit.UpdatedAt,
		}
	}

	return &SearchResult{
		Items:    items,
		Total:    msResp.Total,
		Page:     page,
		PageSize: pageSize,
	}, nil
}
