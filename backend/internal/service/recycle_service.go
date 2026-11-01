// Package service 的回收站模块业务逻辑。
//
// recycle_service.go 实现:
//   - List: 列出回收站(用户/管理员)
//   - Restore: 还原(恢复路径,同名冲突自动重命名)
//   - Purge: 彻底删除(删除存储内容 + 节点元数据 + 回收记录,更新配额)
//   - PurgeExpired: 清理过期回收项(供 scanner 调用)
//
// 跨模块调用只走 permission_service 接口。
package service

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"

	"scloud/internal/http/response"
	"scloud/internal/models"
	"scloud/internal/pkg/id"
	"scloud/internal/pkg/logger"
	pkgpath "scloud/internal/pkg/path"
	"scloud/internal/repository"
	"scloud/internal/storage"
)

// ============================================================================
// 响应结构
// ============================================================================

// RecycleItem 回收站列表项(含节点元信息快照)。
type RecycleItem struct {
	Recycle  *models.Recycle
	NodeName string // 优先用快照 name,回退从原路径提取
	IsDir    bool   // 节点是否为目录
	Size     int64  // 节点大小
}

// RecycleListResult 回收站列表结果。
type RecycleListResult struct {
	Items []RecycleItem
	Total int64
}

// AdminRecycleItem 管理端回收站列表项(含属主用户名)。
type AdminRecycleItem struct {
	Recycle   *models.Recycle
	NodeName  string
	IsDir     bool
	Size      int64
	OwnerName string // 属主用户名(已删除用户回退为空串)
}

// AdminRecycleListResult 管理端回收站列表结果。
type AdminRecycleListResult struct {
	Items []AdminRecycleItem
	Total int64
}

// ============================================================================
// RecycleService — 回收站服务
// ============================================================================

// RecycleService 实现回收站模块的全部业务逻辑。
type RecycleService struct {
	db          *gorm.DB
	recycleRepo repository.RecycleRepository
	nodeRepo    repository.NodeRepository
	userRepo    repository.UserRepository
	storageMgr  storage.Manager
}

// NewRecycleService 创建回收站服务实例。
//
// 参数:
//   - db: GORM 数据库连接(用于事务管理)
//   - recycleRepo: 回收站仓储
//   - nodeRepo: 节点仓储(还原/彻底删除时查询节点)
//   - userRepo: 用户仓储(彻底删除时更新配额)
//   - storageMgr: 存储管理器(彻底删除时清理存储内容)
func NewRecycleService(
	db *gorm.DB,
	recycleRepo repository.RecycleRepository,
	nodeRepo repository.NodeRepository,
	userRepo repository.UserRepository,
	storageMgr storage.Manager,
) *RecycleService {
	return &RecycleService{
		db:          db,
		recycleRepo: recycleRepo,
		nodeRepo:    nodeRepo,
		userRepo:    userRepo,
		storageMgr:  storageMgr,
	}
}

// ============================================================================
// List — 列出回收站
// ============================================================================

// List 列出回收站记录。
// 普通用户只能查看自己的回收项;管理员可查看全量(通过 isAdmin 参数)。
func (s *RecycleService) List(ctx context.Context, user *UserContext, opts repository.ListOptions) (*RecycleListResult, error) {
	records, total, err := s.recycleRepo.FindByUserID(ctx, user.UserID, opts)
	if err != nil {
		return nil, fmt.Errorf("recycle: List: %w", err)
	}

	items := make([]RecycleItem, 0, len(records))
	for _, rec := range records {
		item := RecycleItem{
			Recycle: rec,
			IsDir:   rec.IsDir,
			Size:    rec.SizeBytes,
		}
		// 优先用快照 name;快照为空时回退从原路径提取
		if rec.Name != "" {
			item.NodeName = rec.Name
		} else {
			item.NodeName = pkgpath.Base(rec.Path)
		}
		items = append(items, item)
	}

	return &RecycleListResult{Items: items, Total: total}, nil
}

// AdminList 全站回收站列表(不限属主/删除者),供管理后台使用。
// 复用与 List 相同的条目整形逻辑(NodeName 快照回退),额外附带属主用户名。
func (s *RecycleService) AdminList(ctx context.Context, keyword string, opts repository.ListOptions) (*AdminRecycleListResult, error) {
	rows, total, err := s.recycleRepo.FindAllAdmin(ctx, keyword, opts)
	if err != nil {
		return nil, fmt.Errorf("recycle: AdminList: %w", err)
	}

	items := make([]AdminRecycleItem, 0, len(rows))
	for _, row := range rows {
		item := AdminRecycleItem{
			Recycle:   &row.Recycle,
			IsDir:     row.IsDir,
			Size:      row.SizeBytes,
			OwnerName: row.OwnerName,
		}
		if row.Name != "" {
			item.NodeName = row.Name
		} else {
			item.NodeName = pkgpath.Base(row.Path)
		}
		items = append(items, item)
	}
	return &AdminRecycleListResult{Items: items, Total: total}, nil
}

// ============================================================================
// Restore — 还原
// ============================================================================

// Restore 还原回收站项目。
//
// 逻辑:
//  1. 校验:回收项属于当前用户(或管理员)
//  2. 还原 node:恢复路径原值
//  3. 若原路径已被同名占用 → 自动重命名(加 _restored 后缀)
//  4. 删除 sc_recycle 记录
func (s *RecycleService) Restore(ctx context.Context, user *UserContext, ids []int64) error {
	for _, id := range ids {
		if err := s.restoreOne(ctx, user, id); err != nil {
			return err
		}
	}
	return nil
}

// restoreOne 还原单个回收站项目。
//
// 逻辑:
//  1. 校验:回收项属于当前用户(或管理员)
//  2. 从快照重建 node(复用原 node_id),恢复路径与父子关系
//  3. 若原路径已被同名占用 → 自动重命名(加 _restored 后缀)
//  4. 目录:查找并恢复所有子节点的回收记录(子树恢复)
//  5. 删除 sc_recycle 记录
func (s *RecycleService) restoreOne(ctx context.Context, user *UserContext, recycleID int64) error {
	// 查找回收记录
	rec, err := s.recycleRepo.FindByID(ctx, recycleID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("recycle: Restore find: %w", err)
	}

	// 校验归属(admin 可操作所有)。
	// 删除者与资源属主都算有处置权:共享空间里 "A 删掉 B 的文件" 时,
	// 回收记录会同时出现在双方回收站,两边都应当能自助处理。
	// 仅资源属主或管理员可还原:删除者(DeletedBy)不再拥有处置权。
	// 否则共享空间中"删过他人文件"的用户在授权被撤销后,仍能把内容
	// (含旧快照)写回他人目录,且 ensureParentChain 会以属主身份重建
	// 缺失的父链,使撤权无法真正止损。删除者仍可在回收站列表中看到该条目。
	if user.Role != "admin" && rec.OwnerID != user.UserID {
		return response.ErrNoPermission
	}

	// 确定还原路径与名称。二者必须同源:此前只改 Path 不改 Name(还写回的是
	// 快照原名),会出现 "Path 带 _restored 后缀、Name 仍是原名" 的漂移节点 ——
	// 列表按 Name 渲染、操作按 Path 定位,两条链路不再指向同一实体。
	restoreName := rec.Name
	if restoreName == "" {
		restoreName = pkgpath.Base(rec.Path)
	}
	restorePath := rec.Path
	if conflicting, err := s.nodeRepo.FindByPath(ctx, restorePath); err == nil && conflicting != nil && conflicting.ID != rec.NodeID {
		restorePath, restoreName = s.conflictFreeTarget(ctx, restorePath)
	}
	renamed := restorePath != rec.Path

	// 还原前校验父链存在:父目录可能已被 purge。
	// 沿路径向上找最近存在的祖先目录,在其下逐级重建缺失的目录层,
	// 避免恢复出的节点因父目录缺失而不可见但仍占用配额。
	//
	// parentID 必须回填:重建出来的目录是新 ID,而快照里的 ParentID 仍指向
	// 那个已被物理删除的旧父。不改写的话节点会挂在一条悬空父链上 ——
	// FindByParent 查不到它(列表不显示),FindByPath 却能命中且配额照占,
	// 成为看不见、删不掉的幽灵节点。
	parentID, err := s.ensureParentChain(ctx, rec.OwnerID, pkgpath.Dir(restorePath))
	if err != nil {
		return fmt.Errorf("recycle: Restore ensure parent chain: %w", err)
	}
	var parentIDPtr *int64
	if parentID != 0 {
		pid := parentID
		parentIDPtr = &pid
	}

	// 事务:恢复节点(含子树) + 删除回收记录
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		txCtx := repository.WithTx(ctx, tx)

		// 恢复顶层节点(软删除恢复:清除 deleted_at)
		if err := s.nodeRepo.Restore(txCtx, rec.NodeID); err != nil {
			// 节点可能已被物理删除(旧版本数据),回退到从快照重建
			node := &models.Node{
				ID:          rec.NodeID,
				ParentID:    parentIDPtr,
				Name:        restoreName,
				Path:        restorePath,
				IsDir:       rec.IsDir,
				SizeBytes:   rec.SizeBytes,
				StoragePath: rec.StoragePath,
				StorageID:   rec.StorageID,
				Mime:        rec.Mime,
				Ext:         rec.Ext,
				SHA256:      rec.SHA256,
				OwnerID:     rec.OwnerID,
				HasThumb:    false,
			}
			if err := s.nodeRepo.Create(txCtx, node); err != nil {
				return fmt.Errorf("recycle: Restore create/update node: %w", err)
			}
		} else {
			// 恢复成功,回填路径/名称/父引用。
			// 更新错误必须中断事务:此前 `_ = Update(...)` 吞掉错误后照常删回收
			// 记录,唯一约束冲突时节点停在旧 Path 上并与占位节点形成双记录互相
			// 遮蔽,而回收记录已消失 —— 无法再重试。
			existing, findErr := s.nodeRepo.FindByID(txCtx, rec.NodeID)
			if findErr != nil {
				return fmt.Errorf("recycle: Restore reload node: %w", findErr)
			}
			existing.Path = restorePath
			existing.Name = restoreName
			existing.ParentID = parentIDPtr
			if err := s.nodeRepo.Update(txCtx, existing); err != nil {
				return fmt.Errorf("recycle: Restore update node: %w", err)
			}
		}

		// 目录:查找并恢复所有子节点的回收记录(子树恢复)
		if rec.IsDir {
			childRecs, err := s.recycleRepo.FindByPathPrefix(txCtx, rec.Path)
			if err != nil {
				return fmt.Errorf("recycle: Restore find subtree: %w", err)
			}

			childNodeIDs := make([]int64, 0, len(childRecs))
			for _, childRec := range childRecs {
				// 跳过顶层节点(已恢复)
				if childRec.NodeID == rec.NodeID {
					continue
				}

				// 计算还原路径:顶层目录重命名时子节点路径也需更新。
				// 使用 HasPrefix+TrimPrefix 严格前缀替换,
				// 避免 strings.Replace 在子路径中恰好再次包含 rec.Path 字符串时错位。
				childRestorePath := childRec.Path
				if renamed && strings.HasPrefix(childRec.Path, rec.Path+"/") {
					childRestorePath = restorePath + strings.TrimPrefix(childRec.Path, rec.Path)
				}
				childName := childRec.Name
				if childName == "" {
					childName = pkgpath.Base(childRestorePath)
				}

				// 恢复软删除的子节点
				if err := s.nodeRepo.Restore(txCtx, childRec.NodeID); err != nil {
					// 节点可能已被物理删除,回退到从快照重建
					childNode := &models.Node{
						ID:          childRec.NodeID,
						ParentID:    childRec.ParentID,
						Name:        childName,
						Path:        childRestorePath,
						IsDir:       childRec.IsDir,
						SizeBytes:   childRec.SizeBytes,
						StoragePath: childRec.StoragePath,
						StorageID:   childRec.StorageID,
						Mime:        childRec.Mime,
						Ext:         childRec.Ext,
						SHA256:      childRec.SHA256,
						OwnerID:     childRec.OwnerID,
						HasThumb:    false,
					}
					if err := s.nodeRepo.Create(txCtx, childNode); err != nil {
						// 子节点既无法软恢复、又无法从快照重建,属不可恢复的数据丢失。
						// 整棵子树的还原必须整体回滚(让事务回退、回收记录原样保留),
						// 否则会出现"父目录已恢复、部分子节点却没恢复、且回收记录已被删除"
						// 的半成品状态,留下看不见也无法再重试的孤儿记录。
						return fmt.Errorf("recycle: Restore child node %d unrecoverable, aborting subtree restore: %w", childRec.NodeID, err)
					}
				} else if renamed {
					// 更新子节点路径(顶层目录改名了),错误同样必须中断事务。
					existing, findErr := s.nodeRepo.FindByID(txCtx, childRec.NodeID)
					if findErr == nil && existing != nil {
						existing.Path = childRestorePath
						if err := s.nodeRepo.Update(txCtx, existing); err != nil {
							return fmt.Errorf("recycle: Restore update child %d: %w", childRec.NodeID, err)
						}
					}
				}
				childNodeIDs = append(childNodeIDs, childRec.NodeID)
			}

			// 删除子节点的回收记录
			if len(childNodeIDs) > 0 {
				if err := s.recycleRepo.DeleteByNodeIDs(txCtx, append(childNodeIDs, rec.NodeID)); err != nil {
					return fmt.Errorf("recycle: Restore delete child records: %w", err)
				}
			} else {
				// 仅删除顶层回收记录
				if _, err := s.recycleRepo.Delete(txCtx, recycleID); err != nil {
					return fmt.Errorf("recycle: Restore delete record: %w", err)
				}
			}
		} else {
			// 文件:仅删除回收记录
			if _, err := s.recycleRepo.Delete(txCtx, recycleID); err != nil {
				return fmt.Errorf("recycle: Restore delete record: %w", err)
			}
		}

		return nil
	})
	if err != nil {
		return err
	}

	return nil
}

// ============================================================================
// Purge — 彻底删除
// ============================================================================

// Purge 彻底删除回收站项目。
//
// 逻辑:
//  1. 校验:回收项属于当前用户(**仅资源属主**,管理员例外;见下)
//  2. 从快照取 storage_path,引用计数归零才删除存储内容(参照 recycle_scanner:
//     统计 sc_nodes + sc_node_versions 中引用该路径的存活数量,>0 则跳过物理删除)
//  3. 删除 sc_recycle 记录 + 物理删除节点 + 回退配额:三者必须在同一事务内
//  4. 事务提交后才删存储对象
//
// 处置权口径(与 List / Restore 有意不同):
//   - 列表按"删除者 ∪ 属主"展示:共享空间里 A 删掉 B 的文件时,双方回收站都能看到,
//     都需要自助入口,这是可用性要求;
//   - 还原(非破坏性,可撤销)对两者开放:删除者能撤自己的误删,属主也能接管;
//   - **彻底删除(不可逆)只归属主与 admin**:它会把数据永久销毁,并从属主账上
//     扣减配额,让"被 ACL 授予 Delete 的删除者"拥有这份权力等于绕过了属主的
//     最终处置权(现实语义上 A 不该能替 B 决定"永远不要了")。
//
// 配额语义:进回收站时不扣减,彻底移除出系统时才释放(与 recycle_scanner 的
// 到期清理路径同一口径)。
func (s *RecycleService) Purge(ctx context.Context, user *UserContext, recycleID int64) error {
	// 查找回收记录
	rec, err := s.recycleRepo.FindByID(ctx, recycleID)
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return response.ErrNotFound
		}
		return fmt.Errorf("recycle: Purge find: %w", err)
	}

	// 校验归属:彻底删除只允许资源属主或管理员(删除者仍可还原,见 Restore)。
	if user.Role != "admin" && rec.OwnerID != user.UserID {
		return response.NewApiError(response.ErrCodeNoPermission,
			"仅文件属主可彻底删除;删除者可还原,或等待到期自动清理")
	}

	// 引用计数口径包含 sc_recycle,必须先删自身记录再计数,
	// 否则"自己"会永远算作引用导致 blob 无法回收。
	//
	// 记录删除、节点物理删除、配额回退必须绑定在同一事务里:此前三步各自独立
	// 且回收记录被放在第一步,任一步失败或进程崩溃都会留下"无回收记录、节点仍
	// 软删、配额永久占用"的幽灵数据 —— 前端看不到,也没有任何 API 能再清理它。
	// 清理失败一律返回错误让整笔回滚,重试语义是安全的。
	//
	// 存储对象的删除留在事务提交之后:提前删除若遇上回滚,blob 消失而回收记录
	// 仍在,用户还原时就是不可逆的数据丢失。
	var pendingBlob string
	err = s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		txCtx := repository.WithTx(ctx, tx)

		// 以"影响行数==1"作为退配额前置条件:并发 Purge 同一记录时,仅第一个
		// 真正删除成功(RowsAffected==1)并继续退配额;其余因影响 0 行直接返回已处理,
		// 避免同一记录被多次退配额导致 used_bytes 被多退、配额被低估可被超额上传。
		affected, delErr := s.recycleRepo.Delete(txCtx, recycleID)
		if delErr != nil {
			return fmt.Errorf("recycle: Purge delete record: %w", delErr)
		}
		if affected == 0 {
			// 已被其他并发 Purge 处理(或记录不存在),幂等退出。
			return nil
		}

		// 计数口径(Unscoped 节点排除自身 + 版本 + 其他回收站记录,且限定同一存储后端)
		// 由 recycleRepo.CountBlobReferences 统一保证;Hash 去重下同一 blob 可能
		// 被其他存活节点/软删节点/版本/回收站快照引用,盲目删除会导致其他文件 404。
		if rec.StoragePath != nil && *rec.StoragePath != "" && rec.StorageID != "" {
			refs, refErr := s.recycleRepo.CountBlobReferences(txCtx, rec.StorageID, *rec.StoragePath, rec.NodeID)
			switch {
			case refErr != nil:
				// 计数失败时保守处理:不删除 blob(孤儿 blob 交给 BlobGC)。
				logger.S().Warnw("recycle: count blob references failed, skip blob delete",
					"storage_path", *rec.StoragePath, "err", refErr)
			case refs == 0:
				pendingBlob = *rec.StoragePath
			default:
				logger.S().Infow("recycle: blob still referenced, skipping deletion",
					"storage_path", *rec.StoragePath, "refs", refs)
			}
		}

		// 物理删除节点(从软删除状态彻底移除;引用计数已排除自身)
		if err := s.nodeRepo.HardDelete(txCtx, rec.NodeID); err != nil {
			return fmt.Errorf("recycle: Purge hard delete node: %w", err)
		}

		// 回退属主配额(IncrementUsedBytes 内部已做 0 下界钳制)
		if rec.SizeBytes > 0 && rec.OwnerID > 0 {
			if err := s.userRepo.IncrementUsedBytes(txCtx, rec.OwnerID, -rec.SizeBytes); err != nil {
				return fmt.Errorf("recycle: Purge refund quota: %w", err)
			}
		}
		return nil
	})
	if err != nil {
		return err
	}

	// 事务已提交:删除存储内容,失败不阻塞(可能已被清理,残余由 BlobGC 兜底)。
	if pendingBlob != "" {
		store, serr := s.storageMgr.Get(rec.StorageID)
		if serr != nil {
			logger.S().Warnw("recycle: Purge get storage failed, blob kept",
				"storage_id", rec.StorageID, "err", serr)
			return nil
		}
		if derr := store.Delete(ctx, pendingBlob); derr != nil {
			logger.S().Warnw("recycle: Purge delete blob failed (tolerated)",
				"storage_path", pendingBlob, "err", derr)
		}
	}

	return nil
}

// ============================================================================
// PurgeExpired — 清理过期回收项(供 scanner 调用)
// ============================================================================

// purgeExpiredBatch 过期清理的单批读取条数:回收站积压时分批处理,
// 避免一次性载入全部过期明细(内存与慢查询压力)。
const purgeExpiredBatch = 200

// PurgeExpired 扫描所有过期的回收项并彻底删除。
// 供定时清理任务(scanner)调用。
//
// 分批循环 + 已处理集合:单条 Purge 失败的条目仍留在结果集中,若不加防重
// 会死循环;同一批内全部重复时视为无进展,立即收尾(剩余条目由下一轮
// 清理周期重试)。
func (s *RecycleService) PurgeExpired(ctx context.Context) (int, error) {
	count := 0
	seen := make(map[int64]bool, purgeExpiredBatch)
	for {
		records, err := s.recycleRepo.FindExpired(ctx, time.Now(), purgeExpiredBatch)
		if err != nil {
			return count, fmt.Errorf("recycle: PurgeExpired find: %w", err)
		}
		if len(records) == 0 {
			return count, nil
		}

		progressed := false
		for _, rec := range records {
			if seen[rec.ID] {
				continue // 本轮已失败过的条目:不重试,防止死循环
			}
			seen[rec.ID] = true
			progressed = true

			// 以系统身份清理(无需用户校验)
			adminUser := &UserContext{Role: "admin"}
			if err := s.Purge(ctx, adminUser, rec.ID); err != nil {
				// 单条失败不影响其余清理
				continue
			}
			count++
		}

		if len(records) < purgeExpiredBatch || !progressed {
			return count, nil
		}
	}
}

// ============================================================================
// Empty — 清空回收站
// ============================================================================

// emptyPageSize 清空回收站时的单批读取条数。
const emptyPageSize = 500

// Empty 清空当前用户回收站中**有权彻底删除**的项目。
// 逐条调用 Purge 以复用存储清理 + 配额回退逻辑。
//
// 必须分页循环读取:此前用一次性 PageSize=10000 取"全部",超出上限的回收记录
// 永远读不到 —— 用户在 UI 上点"清空"后它们依然存在,且随着删除积累越来越多。
// 这里每轮都重新读首页(而非递增页码),因为成功 Purge 会让结果集收缩,
// 递增页码会跳过记录。
//
// 跳过非本人属主的记录(共享空间里被别人删除、展示在我回收站的条目):
// Purge 已限定属主,若不在此处跳过,它们会每轮都失败并被计入"未处理",
// 既让计数失去意义,也让"整批都失败"的终止条件变得不可靠。
// EmptyResult 清空回收站的结果（三类计数分开报）。
//
// 为什么必须分开:非属主条目(共享空间里被别人删除、却展示在我回收站的那些)在
// 处置权口径下不允许清空，过去的实现只是 continue 跳过并返回 count=0，前端据此
// 弹"回收站已清空" —— 用户看到的是"点了没反应、列表还在"，完全无从判断卡在哪。
type EmptyResult struct {
	Purged  int `json:"purged"`  // 实际清理的条数
	Skipped int `json:"skipped"` // 非属主:仅可见、不可处置
	Failed  int `json:"failed"`  // 处置时报错(单条失败不影响其余条目)
}

func (s *RecycleService) Empty(ctx context.Context, user *UserContext) (EmptyResult, error) {
	res := EmptyResult{}
	for {
		records, _, err := s.recycleRepo.FindByUserID(ctx, user.UserID, repository.ListOptions{Page: 1, PageSize: emptyPageSize})
		if err != nil {
			return res, fmt.Errorf("recycle: Empty find: %w", err)
		}
		if len(records) == 0 {
			return res, nil
		}

		purgedThisRound := 0
		for _, rec := range records {
			if user.Role != "admin" && rec.OwnerID != user.UserID {
				// 属主不是自己:仅展示,处置权归属主(见 Purge 的处置权口径)。
				res.Skipped++
				continue
			}
			if err := s.Purge(ctx, user, rec.ID); err != nil {
				// 单条失败不影响其余,但必须记账:否则"整批都属于自己却全失败"与
				// "整批都不属于自己"在前端看来完全一样,只能给一句笼统的失败提示。
				res.Failed++
				logger.S().Warnw("recycle: empty purge failed",
					"recycle_id", rec.ID, "error", err)
				continue
			}
			purgedThisRound++
			res.Purged++
		}
		if res.Skipped > 0 {
			logger.S().Infow("recycle: skipped entries not owned by caller",
				"user_id", user.UserID, "skipped", res.Skipped)
		}
		// 本轮一条都没清掉(整批被跳过或整批失败)时终止,避免无限循环。
		if purgedThisRound == 0 {
			return res, nil
		}
	}
}

// ============================================================================
// 辅助函数
// ============================================================================

// conflictRenameMaxRetry 还原时自动重命名的最大尝试次数。
const conflictRenameMaxRetry = 100

// ensureParentChain 确保目录路径 parentPath 的全部层级存在。
// 从 parentPath 沿路径向上找到第一个存在的目录(最近祖先),再在其下逐级
// 重建缺失的目录层(所有者记为 ownerID)。根路径 "/" 视为始终存在。
// 供 Restore 使用:父目录已被 purge 时,恢复出的节点仍有可见的父链。
//
// 返回 parentPath 对应的父目录节点 ID:命中已存在的目录时返回其 ID,重建时返回
// 最深层新建目录的 ID,挂在根目录下时返回 0。调用方必须把该 ID 回填到恢复节点
// 的 ParentID —— 重建出来的目录是新 ID,快照里的旧 ParentID 已指向被物理删除的
// 行,不回填会造出"列表不可见但仍占配额"的幽灵节点。
func (s *RecycleService) ensureParentChain(ctx context.Context, ownerID int64, parentPath string) (int64, error) {
	if parentPath == "" || parentPath == "/" {
		return 0, nil
	}

	// 1. 自下而上收集缺失层级,直到命中已存在的目录(或根)。
	missing := make([]string, 0, 4)
	cur := parentPath
	var anchor *models.Node
	for cur != "/" {
		n, err := s.nodeRepo.FindByPath(ctx, cur)
		if err == nil && n != nil && n.IsDir {
			anchor = n
			break
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return 0, fmt.Errorf("find ancestor %s: %w", cur, err)
		}
		// 命中同路径的文件节点(异常数据)时继续向上,重建时会报同名冲突
		missing = append(missing, cur)
		cur = pkgpath.Dir(cur)
	}

	parentID := int64(0)
	if anchor != nil {
		parentID = anchor.ID
	}
	if len(missing) == 0 {
		return parentID, nil
	}

	// 2. 自上而下重建:missing 逆序存放,反转为从最近祖先向下的顺序。
	for i := len(missing) - 1; i >= 0; i-- {
		p := missing[i]
		dirID, err := id.Next()
		if err != nil {
			return 0, fmt.Errorf("generate dir id for %s: %w", p, err)
		}
		var pid *int64
		if parentID != 0 {
			pid = &parentID
		}
		dirNode := &models.Node{
			ID:       dirID,
			Name:     pkgpath.Base(p),
			Path:     p,
			IsDir:    true,
			ParentID: pid,
			OwnerID:  ownerID,
		}
		if err := s.nodeRepo.Create(ctx, dirNode); err != nil {
			return 0, fmt.Errorf("rebuild missing dir %s: %w", p, err)
		}
		parentID = dirNode.ID
	}
	return parentID, nil
}

// conflictFreeTarget 为被占用的还原路径计算一个空闲的 (路径, 名称)。
//
// 依次尝试 "<name>_restored<ext>"、"<name>_restored_1<ext>"… 直到库中无同名节点。
// 此前只尝试一次后缀:同一路径被反复删除又还原时,第二次就会撞上唯一约束,
// 以数据库错误的形式直接暴露给用户(500 而非可重试的冲突语义)。
func (s *RecycleService) conflictFreeTarget(ctx context.Context, want string) (string, string) {
	dir := pkgpath.Dir(want)
	base := pkgpath.Base(want)
	ext := pkgpath.Ext(base)
	nameOnly := strings.TrimSuffix(base, ext)

	for i := 0; i < conflictRenameMaxRetry; i++ {
		suffix := "_restored"
		if i > 0 {
			suffix = fmt.Sprintf("_restored_%d", i)
		}
		name := nameOnly + suffix + ext
		p := pkgpath.Join(dir, name)
		if _, err := s.nodeRepo.FindByPath(ctx, p); err != nil {
			// 查不到即路径空闲(FindByPath 未命中返回 ErrRecordNotFound)
			return p, name
		}
	}

	// 兜底:极端场景(100 次重命名全部撞名)下用时间戳保证唯一。
	name := fmt.Sprintf("%s_restored_%d%s", nameOnly, time.Now().UnixNano(), ext)
	return pkgpath.Join(dir, name), name
}

// collectSubtreeIDs 递归收集指定父节点下的所有子节点 ID。
func (s *RecycleService) collectSubtreeIDs(ctx context.Context, parentID int64) ([]int64, error) {
	var ids []int64
	children, _, err := s.nodeRepo.FindByParent(ctx, &parentID, repository.ListOptions{PageSize: 500})
	if err != nil {
		return nil, err
	}
	for _, child := range children {
		ids = append(ids, child.ID)
		if child.IsDir {
			subIDs, err := s.collectSubtreeIDs(ctx, child.ID)
			if err != nil {
				return nil, err
			}
			ids = append(ids, subIDs...)
		}
	}
	return ids, nil
}
