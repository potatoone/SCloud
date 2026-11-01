package crypto

import (
	"bytes"
	"errors"
	"testing"
)

// AES-001: 加密后解密恢复原文
func TestEncryptDecrypt_RoundTrip(t *testing.T) {
	key := bytes.Repeat([]byte{0x01}, 32) // AES-256
	plaintext := []byte("hello scloud")

	ct, err := Encrypt(key, plaintext)
	if err != nil {
		t.Fatalf("Encrypt failed: %v", err)
	}
	pt, err := Decrypt(key, ct)
	if err != nil {
		t.Fatalf("Decrypt failed: %v", err)
	}
	if !bytes.Equal(pt, plaintext) {
		t.Errorf("round-trip mismatch: got %q, want %q", pt, plaintext)
	}
}

// AES-002: 同一明文加密两次密文不同（nonce 随机）
func TestEncrypt_DifferentNonce(t *testing.T) {
	key := bytes.Repeat([]byte{0x02}, 32)
	plaintext := []byte("same plaintext")

	ct1, err := Encrypt(key, plaintext)
	if err != nil {
		t.Fatalf("first Encrypt failed: %v", err)
	}
	ct2, err := Encrypt(key, plaintext)
	if err != nil {
		t.Fatalf("second Encrypt failed: %v", err)
	}
	if bytes.Equal(ct1, ct2) {
		t.Error("ciphertexts should differ due to random nonce")
	}
}

// AES-003: 篡改密文后解密失败
func TestDecrypt_TamperedCiphertext(t *testing.T) {
	key := bytes.Repeat([]byte{0x03}, 32)
	plaintext := []byte("tamper test")

	ct, err := Encrypt(key, plaintext)
	if err != nil {
		t.Fatalf("Encrypt failed: %v", err)
	}
	// 篡改中间字节
	if len(ct) > 5 {
		ct[len(ct)/2] ^= 0xFF
	}
	_, err = Decrypt(key, ct)
	if err == nil {
		t.Error("Decrypt should fail on tampered ciphertext")
	}
}

// AES-004: 密文短于 nonce 长度
func TestDecrypt_TooShort(t *testing.T) {
	key := bytes.Repeat([]byte{0x04}, 32)
	shortCT := make([]byte, 5) // 5 字节，少于 12 字节 nonce

	_, err := Decrypt(key, shortCT)
	if !errors.Is(err, ErrCiphertextTooShort) {
		t.Errorf("expected ErrCiphertextTooShort, got %v", err)
	}
}

// AES-005: 无效 key 长度
func TestEncrypt_InvalidKeyLength(t *testing.T) {
	key := bytes.Repeat([]byte{0x05}, 10) // 10 字节，无效
	plaintext := []byte("test")

	_, err := Encrypt(key, plaintext)
	if err == nil {
		t.Error("Encrypt should fail with invalid key length")
	}
}

// AES-006: 字符串加解密往返
func TestEncryptString_DecryptString_RoundTrip(t *testing.T) {
	key := bytes.Repeat([]byte{0x06}, 32)
	plaintext := "secret-token"

	ct, err := EncryptString(key, plaintext)
	if err != nil {
		t.Fatalf("EncryptString failed: %v", err)
	}
	pt, err := DecryptString(key, ct)
	if err != nil {
		t.Fatalf("DecryptString failed: %v", err)
	}
	if pt != plaintext {
		t.Errorf("round-trip mismatch: got %q, want %q", pt, plaintext)
	}
}

// AES-007: 无效 Base64 输入
func TestDecryptString_InvalidBase64(t *testing.T) {
	key := bytes.Repeat([]byte{0x07}, 32)

	_, err := DecryptString(key, "!!!not-base64!!!")
	if err == nil {
		t.Error("DecryptString should fail on invalid base64")
	}
}

// AES-008: 空明文加密
func TestEncrypt_EmptyPlaintext(t *testing.T) {
	key := bytes.Repeat([]byte{0x08}, 32)
	plaintext := []byte("")

	ct, err := Encrypt(key, plaintext)
	if err != nil {
		t.Fatalf("Encrypt failed: %v", err)
	}
	pt, err := Decrypt(key, ct)
	if err != nil {
		t.Fatalf("Decrypt failed: %v", err)
	}
	if len(pt) != 0 {
		t.Errorf("expected empty plaintext, got %d bytes", len(pt))
	}
}

// AES-009: AES-128 密钥
func TestEncrypt_AES128(t *testing.T) {
	key := bytes.Repeat([]byte{0x09}, 16) // AES-128
	plaintext := []byte("aes-128 test")

	ct, err := Encrypt(key, plaintext)
	if err != nil {
		t.Fatalf("Encrypt failed: %v", err)
	}
	pt, err := Decrypt(key, ct)
	if err != nil {
		t.Fatalf("Decrypt failed: %v", err)
	}
	if !bytes.Equal(pt, plaintext) {
		t.Errorf("round-trip mismatch: got %q, want %q", pt, plaintext)
	}
}

// AES-010: AES-192 密钥
func TestEncrypt_AES192(t *testing.T) {
	key := bytes.Repeat([]byte{0x0A}, 24) // AES-192
	plaintext := []byte("aes-192 test")

	ct, err := Encrypt(key, plaintext)
	if err != nil {
		t.Fatalf("Encrypt failed: %v", err)
	}
	pt, err := Decrypt(key, ct)
	if err != nil {
		t.Fatalf("Decrypt failed: %v", err)
	}
	if !bytes.Equal(pt, plaintext) {
		t.Errorf("round-trip mismatch: got %q, want %q", pt, plaintext)
	}
}
