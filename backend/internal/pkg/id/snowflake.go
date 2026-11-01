// Package id 提供分布式唯一 ID 生成能力。
package id

import (
	"errors"
	"sync"
	"time"
)

const (
	// epoch Snowflake 起始纪元(毫秒):2024-01-01 00:00:00 UTC。
	epoch int64 = 1704067200000

	workerIDBits = uint(10) // 机器 ID 位数,最多支持 1024 个实例
	sequenceBits = uint(12) // 序列号位数,每毫秒最多生成 4096 个 ID

	// maxWorkerID 最大机器 ID。
	maxWorkerID = int64(-1) ^ (int64(-1) << workerIDBits) // 1023
	// maxSequence 最大序列号。
	maxSequence = int64(-1) ^ (int64(-1) << sequenceBits) // 4095

	// timeShift 时间戳左移位数。
	timeShift = workerIDBits + sequenceBits // 22
	// workerIDShift 机器 ID 左移位数。
	workerIDShift = sequenceBits // 12
)

// 预定义错误。
var (
	ErrWorkerIDOutOfRange = errors.New("id: worker id out of range [0, 1023]")
	ErrClockMovedBackward = errors.New("id: clock moved backwards")
	ErrNotInitialized     = errors.New("id: snowflake generator not initialized, call Init() first")
)

// Snowflake 基于 Twitter Snowflake 算法的 64 位唯一 ID 生成器,线程安全。
//
// ID 结构(高位 → 低位):
//
//	1 bit 符号位(恒 0) | 41 bit 毫秒时间戳 | 10 bit 机器 ID | 12 bit 序列号
type Snowflake struct {
	mu       sync.Mutex
	workerID int64
	lastTS   int64
	seq      int64
}

// NewSnowflake 创建一个 Snowflake 生成器,workerID 取值范围 [0, 1023]。
func NewSnowflake(workerID int64) (*Snowflake, error) {
	if workerID < 0 || workerID > maxWorkerID {
		return nil, ErrWorkerIDOutOfRange
	}
	return &Snowflake{workerID: workerID}, nil
}

// NextID 生成并返回下一个全局唯一 ID。
// 当检测到时钟回拨时返回错误;当单毫秒内序列号耗尽时自旋等待下一毫秒。
func (s *Snowflake) NextID() (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now().UnixMilli()
	if now < s.lastTS {
		return 0, ErrClockMovedBackward
	}

	if now == s.lastTS {
		s.seq = (s.seq + 1) & maxSequence
		if s.seq == 0 {
			// 当前毫秒序列号耗尽,自旋等待下一毫秒
			for now <= s.lastTS {
				now = time.Now().UnixMilli()
			}
		}
	} else {
		s.seq = 0
	}

	s.lastTS = now

	id := (now-epoch)<<timeShift | (s.workerID << workerIDShift) | s.seq
	return id, nil
}

// ---- 默认全局生成器 ----

var (
	defaultNode *Snowflake
	defaultMu   sync.Mutex
)

// Init 初始化全局默认 Snowflake 生成器,通常在应用启动时调用一次。
func Init(workerID int64) error {
	s, err := NewSnowflake(workerID)
	if err != nil {
		return err
	}
	defaultMu.Lock()
	defaultNode = s
	defaultMu.Unlock()
	return nil
}

// Next 使用全局默认生成器生成 ID,需先调用 Init 完成初始化。
func Next() (int64, error) {
	defaultMu.Lock()
	s := defaultNode
	defaultMu.Unlock()
	if s == nil {
		return 0, ErrNotInitialized
	}
	return s.NextID()
}
