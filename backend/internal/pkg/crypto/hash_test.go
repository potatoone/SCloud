package crypto

import (
	"bytes"
	"math/rand"
	"testing"
)

// HASH-001: 已知值哈希校验
func TestSHA256Hex_KnownValue(t *testing.T) {
	got := SHA256Hex([]byte("hello"))
	want := "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
	if got != want {
		t.Errorf("SHA256Hex(\"hello\") = %s, want %s", got, want)
	}
}

// HASH-002: 空输入
func TestSHA256Hex_Empty(t *testing.T) {
	got := SHA256Hex([]byte(""))
	want := "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	if got != want {
		t.Errorf("SHA256Hex(\"\") = %s, want %s", got, want)
	}
}

// HASH-003: MD5 已知值
func TestMD5Hex_KnownValue(t *testing.T) {
	got := MD5Hex([]byte("hello"))
	want := "5d41402abc4b2a76b9719d911017c592"
	if got != want {
		t.Errorf("MD5Hex(\"hello\") = %s, want %s", got, want)
	}
}

// HASH-004: 流式哈希与内存哈希一致
func TestSHA256Reader_LargeData(t *testing.T) {
	data := make([]byte, 1024*1024) // 1MB
	rand.Read(data)

	streamHash, err := SHA256Reader(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("SHA256Reader failed: %v", err)
	}
	memHash := SHA256Hex(data)
	if streamHash != memHash {
		t.Errorf("stream hash != mem hash: %s != %s", streamHash, memHash)
	}
}

// HASH-005: 空 Reader
func TestSHA256Reader_Empty(t *testing.T) {
	empty := bytes.NewReader([]byte{})
	got, err := SHA256Reader(empty)
	if err != nil {
		t.Fatalf("SHA256Reader failed: %v", err)
	}
	want := SHA256Hex([]byte{})
	if got != want {
		t.Errorf("SHA256Reader(empty) = %s, want %s", got, want)
	}
}

// HASH-006: 分块读取一致性
func TestMD5Reader_Chunked(t *testing.T) {
	data := make([]byte, 10*1024) // 10KB
	rand.Read(data)

	streamHash, err := MD5Reader(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("MD5Reader failed: %v", err)
	}
	memHash := MD5Hex(data)
	if streamHash != memHash {
		t.Errorf("MD5Reader != MD5Hex: %s != %s", streamHash, memHash)
	}
}
