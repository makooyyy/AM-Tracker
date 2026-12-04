plugins { id("com.android.application") version "9.3.1" }

val signingVariables = listOf("AM_KEYSTORE", "AM_STORE_PASSWORD", "AM_KEY_ALIAS", "AM_KEY_PASSWORD")
val canSign = signingVariables.all { !System.getenv(it).isNullOrBlank() }

android {
    namespace = "com.amtracker.app"
    compileSdk = 37
    defaultConfig {
        applicationId = "com.amtracker.app"
        minSdk = 26
        targetSdk = 36
        versionCode = 2
        versionName = "1.0.1"
    }
    signingConfigs {
        if (canSign) create("release") {
            storeFile = file(System.getenv("AM_KEYSTORE"))
            storePassword = System.getenv("AM_STORE_PASSWORD")
            keyAlias = System.getenv("AM_KEY_ALIAS")
            keyPassword = System.getenv("AM_KEY_PASSWORD")
        }
    }
    buildTypes {
        debug { applicationIdSuffix = ".debug" }
        release { if (canSign) signingConfig = signingConfigs.getByName("release") }
    }
}
tasks.configureEach {
    if (name == "preReleaseBuild") doFirst {
        check(canSign) { "Configure Android signing before building a Release APK." }
    }
}
dependencies {
    implementation("androidx.activity:activity:1.10.1")
    implementation("androidx.webkit:webkit:1.14.0")
}
