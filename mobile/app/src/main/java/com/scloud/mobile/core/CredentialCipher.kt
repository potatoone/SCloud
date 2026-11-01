package com.scloud.mobile.core

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 本地凭证加密工具 —— AndroidKeyStore 内的 AES-256-GCM。
 *
 * 为什么需要：refresh token 可换取新的 access token，等价于长期凭证；而 DataStore
 * 是应用私有目录下的明文文件，root / 取证 / 调试设备可直接读取。
 *
 * 实现要点：
 * - 密钥由系统 KeyStore 生成并保存在 TEE/StrongBox，不可导出；应用卸载即失效；
 * - 密文格式为 Base64(iv(12B) || ciphertext || tag(16B))，IV 每次加密随机；
 * - 不引入第三方依赖（`androidx.security:security-crypto` 已停止维护）。
 *
 * 失败语义：设备 Keystore 不可用时 encrypt 返回 null，调用方应放弃持久化
 * （宁可不记登录，也不落明文）。
 */
object CredentialCipher {

    private const val KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "scloud_credential_key"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val GCM_TAG_BITS = 128

    /** GCM 标准 IV 长度（字节）。 */
    private const val GCM_IV_BYTES = 12

    /** 获取（或首次生成）KeyStore 中的 AES 密钥。 */
    private fun secretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }

    /** 加密明文为 Base64 字符串；失败（Keystore 不可用）返回 null。 */
    fun encrypt(plain: String): String? = runCatching {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        val encrypted = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        Base64.encodeToString(cipher.iv + encrypted, Base64.NO_WRAP)
    }.getOrNull()

    /** 解密 encrypt 的产物；失败（密钥被清除/密文损坏）返回 null。 */
    fun decrypt(encoded: String): String? = runCatching {
        val raw = Base64.decode(encoded, Base64.NO_WRAP)
        require(raw.size > GCM_IV_BYTES) { "credential ciphertext too short" }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(
            Cipher.DECRYPT_MODE,
            secretKey(),
            GCMParameterSpec(GCM_TAG_BITS, raw, 0, GCM_IV_BYTES),
        )
        String(cipher.doFinal(raw, GCM_IV_BYTES, raw.size - GCM_IV_BYTES), Charsets.UTF_8)
    }.getOrNull()
}
