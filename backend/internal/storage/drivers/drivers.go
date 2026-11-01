// Package drivers 聚合注册全部存储驱动。
//
// 各驱动包在 init() 中调用 storage.RegisterDriver 注册自身工厂,
// 只有被 blank import 才会生效。本包集中 blank import 所有驱动,
// 任何需要构造 storage.Manager 的进程(主进程 scloud、独立进程 scloud-scanner 等)
// 只需 blank import 本包即可,避免各进程零散导入时漏掉某个驱动
// (曾出现 scanner 启动报 "unknown driver: local")。
//
// 新增驱动时在此处补一行 blank import,所有进程同时生效。
package drivers

import (
	_ "scloud/internal/storage/local"
	_ "scloud/internal/storage/s3"
	_ "scloud/internal/storage/webdav_proxy"
)
