# SCloud Android ProGuard 规则
# 框架阶段 release 未开启混淆（isMinifyEnabled=false），
# 启用混淆时保留以下序列化模型字段名（与后端 JSON 契约对齐）。

-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.**

# kotlinx.serialization：保留 @Serializable 类的 serializer
-keepclassmembers class com.scloud.mobile.data.model.** {
    *** Companion;
}
-keepclasseswithmembers class com.scloud.mobile.data.model.** {
    kotlinx.serialization.KSerializer serializer(...);
}
