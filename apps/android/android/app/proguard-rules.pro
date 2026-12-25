# LibboxAdapter uses reflection by class and method name. gomobile also binds JNI by name.
-keep class io.nekohasekai.libbox.** { *; }
-keep class go.** { *; }

# Capacitor discovers plugins and callbacks through runtime annotations.
-keepattributes Signature,InnerClasses,EnclosingMethod,*Annotation*
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
}

-keep class org.prismflow.app.MainActivity { *; }
-keep class org.prismflow.app.QrScanActivity { *; }
-keep class org.prismflow.app.ProxyBridgePlugin { *; }
-keep class org.prismflow.app.ProxyVpnService { *; }
-keep class org.prismflow.app.ProxyTileService { *; }
-keep class org.prismflow.app.LibboxAdapter { *; }

# Keep names for reachable library code while allowing unused implementations to be removed.
-keep,allowshrinking,allowoptimization class okhttp3.** { *; }
-keep,allowshrinking,allowoptimization class okio.** { *; }
-keep,allowshrinking,allowoptimization class androidx.camera.** { *; }
-keep,allowshrinking,allowoptimization class com.google.zxing.** { *; }

# Optional JVM TLS providers and compile-time nullability annotations.
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn javax.annotation.**
