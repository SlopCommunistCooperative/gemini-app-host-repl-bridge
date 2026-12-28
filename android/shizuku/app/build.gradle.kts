plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

val appVersionName = providers.gradleProperty("appVersionName").orElse("1.0.0").get()
val appVersionCode = providers.gradleProperty("appVersionCode").orElse("1").get().toInt()
val generatedAssetsDir = providers.gradleProperty("hostReplAssetsDir").orNull

val signingKeystorePath = providers.environmentVariable("SIGNING_KEYSTORE_PATH").orNull?.takeIf { it.isNotBlank() }
val signingKeystorePassword = providers.environmentVariable("SIGNING_KEYSTORE_PASSWORD").orNull?.takeIf { it.isNotBlank() }
val signingKeyAlias = providers.environmentVariable("SIGNING_KEY_ALIAS").orNull?.takeIf { it.isNotBlank() }
val signingKeyPassword = providers.environmentVariable("SIGNING_KEY_PASSWORD").orNull?.takeIf { it.isNotBlank() }
val signingEnvironment = listOf(
    "SIGNING_KEYSTORE_PATH" to signingKeystorePath,
    "SIGNING_KEYSTORE_PASSWORD" to signingKeystorePassword,
    "SIGNING_KEY_ALIAS" to signingKeyAlias,
    "SIGNING_KEY_PASSWORD" to signingKeyPassword,
)
val releaseSigningEnabled = signingEnvironment.any { it.second != null }
if (releaseSigningEnabled) {
    val missing = signingEnvironment.filter { it.second == null }.map { it.first }
    check(missing.isEmpty()) {
        "Incomplete release signing environment; missing: ${missing.joinToString(", ")}"
    }
}

android {
    namespace = "io.github.slopcommunistcooperative.hostrepl"
    compileSdk = 37
    compileSdkMinor = 1

    defaultConfig {
        applicationId = "io.github.slopcommunistcooperative.hostrepl"
        minSdk = 26
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionName
    }

    if (generatedAssetsDir != null) {
        sourceSets.getByName("main").assets.directories.add(generatedAssetsDir)
    }

    signingConfigs {
        if (releaseSigningEnabled) {
            create("release") {
                val keystore = file(requireNotNull(signingKeystorePath) { "SIGNING_KEYSTORE_PATH is required" })
                check(keystore.isFile) { "SIGNING_KEYSTORE_PATH does not point to a file: $keystore" }
                storeFile = keystore
                storePassword = requireNotNull(signingKeystorePassword) { "SIGNING_KEYSTORE_PASSWORD is required" }
                keyAlias = requireNotNull(signingKeyAlias) { "SIGNING_KEY_ALIAS is required" }
                keyPassword = requireNotNull(signingKeyPassword) { "SIGNING_KEY_PASSWORD is required" }
            }
        }
    }

    buildFeatures {
        aidl = true
        buildConfig = true
        compose = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            // Sideloadable release APK: use the CI release keystore when the
            // SIGNING_* environment variables are provided, otherwise fall back
            // to the local debug keystore for development builds.
            signingConfig = if (releaseSigningEnabled) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2026.12.00")
    implementation(composeBom)

    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.11.1")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.animation:animation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core:1.7.8")
    debugImplementation("androidx.compose.ui:ui-tooling")

    implementation("dev.rikka.shizuku:api:13.1.5")
    implementation("dev.rikka.shizuku:provider:13.1.5")
}
