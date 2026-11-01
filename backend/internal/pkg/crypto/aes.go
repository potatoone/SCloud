package crypto

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
)

// 预定义错误。
var (
	// ErrCiphertextTooShort 密文长度不足以包含 nonce。
	ErrCiphertextTooShort = errors.New("crypto: ciphertext too short")
)

// Encrypt 使用 AES-GCM 加密明文。
// key 长度须为 16(AES-128)/ 24(AES-192)/ 32(AES-256)字节。
// 返回的密文格式: nonce(12 字节) || ciphertext || GCM tag(16 字节)。
// 用于存储后端凭证、分享链接等敏感数据的加密。
func Encrypt(key, plaintext []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("crypto: create aes cipher: %w", err)
	}

	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("crypto: create gcm: %w", err)
	}

	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, fmt.Errorf("crypto: generate nonce: %w", err)
	}

	// Seal 将 nonce 追加到密文头部: nonce || ciphertext || tag
	return gcm.Seal(nonce, nonce, plaintext, nil), nil
}

// Decrypt 使用 AES-GCM 解密密文。
// key 须与加密时使用的 key 一致。
// 密文格式须为: nonce(12 字节) || ciphertext || GCM tag(16 字节)。
func Decrypt(key, ciphertext []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("crypto: create aes cipher: %w", err)
	}

	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("crypto: create gcm: %w", err)
	}

	nonceSize := gcm.NonceSize()
	if len(ciphertext) < nonceSize {
		return nil, ErrCiphertextTooShort
	}

	nonce, ct := ciphertext[:nonceSize], ciphertext[nonceSize:]
	plaintext, err := gcm.Open(nil, nonce, ct, nil)
	if err != nil {
		return nil, fmt.Errorf("crypto: gcm decrypt: %w", err)
	}
	return plaintext, nil
}

// EncryptString 是 Encrypt 的字符串便捷封装,密文以 Base64(标准)编码返回。
// 适用于将加密结果存入数据库字段或 JSON 配置。
func EncryptString(key []byte, plaintext string) (string, error) {
	ct, err := Encrypt(key, []byte(plaintext))
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(ct), nil
}

// DecryptString 是 Decrypt 的字符串便捷封装,输入为 Base64(标准)编码的密文。
func DecryptString(key []byte, ciphertext string) (string, error) {
	ct, err := base64.StdEncoding.DecodeString(ciphertext)
	if err != nil {
		return "", fmt.Errorf("crypto: base64 decode: %w", err)
	}
	pt, err := Decrypt(key, ct)
	if err != nil {
		return "", err
	}
	return string(pt), nil
}
