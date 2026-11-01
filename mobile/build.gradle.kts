/*
 * SCloud Android — 工程根构建脚本。
 *
 * 插件版本集中在 plugins 块声明，模块级不再重复指定版本，
 * 保证 app 模块与根工程使用同一套构建工具链。
 */
plugins {
    id("com.android.application") version "8.7.3" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.0.21" apply false
    id("org.jetbrains.kotlin.plugin.serialization") version "2.0.21" apply false
}
