plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.chaitanya.guardian"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.chaitanya.guardian"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "1.0.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    // Offline in-RAM keyword spotting (zero audio uploaded or saved to disk)
    implementation("com.alphacephei:vosk-android:0.3.47")

    // Silent GPS fetch on wake-phrase match
    implementation("com.google.android.gms:play-services-location:21.3.0")

    // HTTPS POST /api/arm dispatch
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
