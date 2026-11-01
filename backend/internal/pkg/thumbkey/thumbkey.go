// Package thumbkey 统一缩略图缓存的键格式。
//
// 为什么单独成包:同一个键在**三处**被独立实现过 —— 读取方
// (internal/service/thumbnail_service.go 的 thumbKey)、异步生成方
// (internal/tasks/tasks/thumbnail_task.go 的 thumbnailCachePath)与回收方
// (internal/scanner/consistency_scanner.go 的 BlobGC)。三份实现一旦漂移,
// 后果不对称:读取方写错只是取不到缓存(可自愈),而回收方写错会把**仍在被读取的
// 缩略图**判成孤儿删掉(表现为缩略图随机消失后重新生成)。故统一到此。
//
// 键格式:.thumbnails/<hash>_<size>.png,其中 hash 依下列优先级派生:
//  1. 节点 sha256(内容寻址,天然与去重共享同一份缩略图);
//  2. 无 sha256 时用 storage_path 的 sha256;
//  3. 都没有时用节点 ID 的 sha256。
package thumbkey

import (
	"strconv"

	"scloud/internal/models"
	"scloud/internal/pkg/crypto"
)

// Prefix 缩略图缓存目录前缀(存储后端内的相对路径)。
const Prefix = ".thumbnails/"

// Suffix 缩略图文件扩展名。
const Suffix = ".png"

// Hash 返回节点对应的缩略图 hash(见包注释的优先级)。
func Hash(node *models.Node) string {
	if node == nil {
		return ""
	}
	switch {
	case node.SHA256 != nil && *node.SHA256 != "":
		return *node.SHA256
	case node.StoragePath != nil && *node.StoragePath != "":
		return crypto.SHA256Hex([]byte(*node.StoragePath))
	default:
		return crypto.SHA256Hex([]byte(strconv.FormatInt(node.ID, 10)))
	}
}

// Key 返回节点在指定短边像素下的缩略图缓存键。
func Key(node *models.Node, size int) string {
	return Prefix + Hash(node) + "_" + strconv.Itoa(size) + Suffix
}
