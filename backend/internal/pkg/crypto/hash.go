// Package crypto 提供哈希计算与对称加解密能力。
// hash.go 提供 SHA-256 / MD5 哈希计算;aes.go 提供 AES-GCM 加解密。
package crypto

import (
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"hash"
	"io"
)

// SHA256Hex 计算给定数据的 SHA-256 哈希,返回十六进制小写字符串(64 字符)。
// 用于文件内容校验、秒传去重等场景。
func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// MD5Hex 计算给定数据的 MD5 哈希,返回十六进制小写字符串(32 字符)。
// 注意:MD5 不具备抗碰撞性,仅用于非安全场景(如秒传辅助校验)。
func MD5Hex(data []byte) string {
	sum := md5.Sum(data)
	return hex.EncodeToString(sum[:])
}

// SHA256Reader 从 reader 流式读取数据并计算 SHA-256,返回十六进制小写字符串。
// 适用于大文件,避免一次性加载到内存。
func SHA256Reader(r io.Reader) (string, error) {
	return hashReader(r, sha256.New())
}

// MD5Reader 从 reader 流式读取数据并计算 MD5,返回十六进制小写字符串。
func MD5Reader(r io.Reader) (string, error) {
	return hashReader(r, md5.New())
}

// hashReader 使用给定 hash.Hash 从 reader 流式计算哈希。
func hashReader(r io.Reader, h hash.Hash) (string, error) {
	if _, err := io.Copy(h, r); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
