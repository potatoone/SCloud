# pkg/crypto — 加密与哈希

> 源文件：`internal/pkg/crypto/aes.go`、`internal/pkg/crypto/hash.go`  
> 优先级：**P0（安全关键）**

---

## aes_test.go

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| AES-001 | `TestEncryptDecrypt_RoundTrip` | 加密后解密恢复原文 | key=32字节, plaintext="hello scloud" | 解密后==原文 |
| AES-002 | `TestEncrypt_DifferentNonce` | 同一明文加密两次密文不同 | 相同 key + plaintext 加密两次 | 两次密文不同（nonce 随机） |
| AES-003 | `TestDecrypt_TamperedCiphertext` | 篡改密文后解密失败 | 修改密文中间字节 | 返回 error（GCM tag 校验失败） |
| AES-004 | `TestDecrypt_TooShort` | 密文短于 nonce 长度 | ciphertext=5字节 | 返回 `ErrCiphertextTooShort` |
| AES-005 | `TestEncrypt_InvalidKeyLength` | 无效 key 长度 | key=10字节 | 返回 error（aes.NewCipher 失败） |
| AES-006 | `TestEncryptString_DecryptString_RoundTrip` | 字符串加解密往返 | key=32字节, plaintext="secret-token" | 解密后==原文 |
| AES-007 | `TestDecryptString_InvalidBase64` | 无效 Base64 输入 | ciphertext="!!!not-base64!!!" | 返回 error（base64 解码失败） |
| AES-008 | `TestEncrypt_EmptyPlaintext` | 空明文加密 | plaintext="" | 成功，解密后=="" |
| AES-009 | `TestEncrypt_AES128` | AES-128 密钥 | key=16字节 | 成功往返 |
| AES-010 | `TestEncrypt_AES192` | AES-192 密钥 | key=24字节 | 成功往返 |

---

## hash_test.go

| 用例编号 | 测试函数 | 描述 | 输入 | 预期输出 |
|---|---|---|---|---|
| HASH-001 | `TestSHA256Hex_KnownValue` | 已知值哈希校验 | "hello" | "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" |
| HASH-002 | `TestSHA256Hex_Empty` | 空输入 | "" | "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" |
| HASH-003 | `TestMD5Hex_KnownValue` | MD5 已知值 | "hello" | "5d41402abc4b2a76b9719d911017c592" |
| HASH-004 | `TestSHA256Reader_LargeData` | 流式哈希与内存哈希一致 | 1MB 随机数据 | SHA256Reader == SHA256Hex |
| HASH-005 | `TestSHA256Reader_Empty` | 空 Reader | 空 bytes.Reader | 返回空哈希，无 error |
| HASH-006 | `TestMD5Reader_Chunked` | 分块读取一致性 | 10KB 数据分 1KB 块 | MD5Reader == MD5Hex |
