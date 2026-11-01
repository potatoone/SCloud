/*
 * SCloud Android — 模块注册。
 *
 * 工程只包含 app 模块（单模块架构）；
 * 若后续拆分 core/data/ui 多模块，在此追加 include。
 */
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "scloud-mobile"
include(":app")
