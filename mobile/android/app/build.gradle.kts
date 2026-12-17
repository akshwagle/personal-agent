import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import groovy.json.JsonSlurper
import java.net.URI
import java.util.Properties
import java.security.MessageDigest

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val fixtureCa = providers.gradleProperty("agentFixtureCa")
val firebaseClient = providers.gradleProperty("agentGoogleServices")
val firebaseResources = layout.buildDirectory.dir("firebase-res")
val voskModelZip = providers.gradleProperty("voskModelZip")
val voskModelSha256 = providers.gradleProperty("voskModelSha256")
val voskModelSkip = providers.gradleProperty("voskModelSkip")
val voskAssets = layout.buildDirectory.dir("vosk-assets")
val phoneShellAssets = layout.buildDirectory.dir("phone-shell-assets")
val voskModelUrl = "https://alphacephei.com/vosk/models/vosk-model-small-en-in-0.4.zip"

android {
    namespace = "local.personalagent.android"
    compileSdk = 36
    buildFeatures { buildConfig = true }

    defaultConfig {
        applicationId = "local.personalagent.android"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") }
    }

    // Release signing comes from keystore.properties (git-ignored): storeFile, storePassword, keyAlias, keyPassword.
    // Without that file the release build stays unsigned and CI falls back to the debug-signed APK.
    val keystoreProps = Properties().apply { rootProject.file("keystore.properties").takeIf { it.isFile }?.inputStream()?.use { load(it) } }
    if (keystoreProps.containsKey("storeFile")) {
        signingConfigs.create("release") {
            storeFile = rootProject.file(keystoreProps.getProperty("storeFile"))
            storePassword = keystoreProps.getProperty("storePassword")
            keyAlias = keystoreProps.getProperty("keyAlias")
            keyPassword = keystoreProps.getProperty("keyPassword")
        }
    }

    buildTypes {
        release {
            signingConfigs.findByName("release")?.let { signingConfig = it }
        }
        debug {
            if (fixtureCa.isPresent) {
                applicationIdSuffix = ".fixture"
                manifestPlaceholders["networkConfig"] = "@xml/fixture_network_security"
            }
        }
    }
    defaultConfig.manifestPlaceholders["networkConfig"] = "@xml/network_security"

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    sourceSets.getByName("main").res.srcDir(firebaseResources)
    sourceSets.getByName("main").assets.srcDir(voskAssets)
    sourceSets.getByName("main").assets.srcDir(phoneShellAssets)
    sourceSets.getByName("debug").res.srcDir(layout.buildDirectory.dir("fixture-res"))
}

kotlin { compilerOptions { jvmTarget.set(JvmTarget.JVM_17) } }

val prepareFixtureResources by tasks.registering {
    val output = layout.buildDirectory.dir("fixture-res")
    outputs.dir(output)
    inputs.property("fixtureCa", fixtureCa.orElse(""))
    if (fixtureCa.isPresent) inputs.file(fixtureCa.map(::file))
    doLast {
        val directory = output.get().asFile
        directory.deleteRecursively()
        if (!fixtureCa.isPresent) return@doLast
        directory.resolve("raw/fixture_ca.pem").also { target ->
            target.parentFile.mkdirs()
            file(fixtureCa.get()).copyTo(target)
        }
        directory.resolve("xml/fixture_network_security.xml").also { target ->
            target.parentFile.mkdirs()
            target.writeText("""
                <network-security-config>
                    <base-config cleartextTrafficPermitted="false" />
                    <domain-config cleartextTrafficPermitted="false">
                        <domain includeSubdomains="false">localhost</domain>
                        <trust-anchors><certificates src="@raw/fixture_ca" /></trust-anchors>
                    </domain-config>
                </network-security-config>
            """.trimIndent())
        }
    }
}

val prepareFirebaseResources by tasks.registering {
    outputs.dir(firebaseResources)
    inputs.property("firebaseClient", firebaseClient.orElse(""))
    if (firebaseClient.isPresent) inputs.file(firebaseClient.map(::file))
    doLast {
        val directory = firebaseResources.get().asFile
        directory.deleteRecursively()
        if (!firebaseClient.isPresent) return@doLast
        require(!fixtureCa.isPresent) { "Use a separate Android build for loopback fixtures and Firebase." }
        val data = JsonSlurper().parse(file(firebaseClient.get())) as? Map<*, *> ?: error("Invalid Firebase Android configuration.")
        val project = data["project_info"] as? Map<*, *> ?: error("Missing Firebase project configuration.")
        val clients = data["client"] as? List<*> ?: error("Missing Firebase app configuration.")
        val client = clients.filterIsInstance<Map<*, *>>().singleOrNull {
            ((it["client_info"] as? Map<*, *>)?.get("android_client_info") as? Map<*, *>)?.get("package_name") == "local.personalagent.android"
        } ?: error("Register exactly one Firebase Android client for local.personalagent.android.")
        val clientInfo = client["client_info"] as Map<*, *>
        val apiKeys = client["api_key"] as? List<*> ?: error("Missing Firebase client API key configuration.")
        val apiKey = (apiKeys.firstOrNull() as? Map<*, *>)?.get("current_key")
        val appId = clientInfo["mobilesdk_app_id"] as? String
        val projectId = project["project_id"] as? String
        val projectNumber = project["project_number"] as? String
        require(appId?.matches(Regex("1:[0-9]+:android:[a-f0-9]+")) == true && projectId?.matches(Regex("[a-z0-9-]{2,60}")) == true &&
            projectNumber?.matches(Regex("[0-9]{5,30}")) == true && apiKey is String && apiKey.matches(Regex("[A-Za-z0-9_-]{20,120}"))) {
            "The Firebase Android configuration contains missing or invalid fields."
        }
        val target = directory.resolve("values/firebase_client.xml")
        target.parentFile.mkdirs()
        target.writeText("""
            <resources>
                <string name="google_app_id" translatable="false">$appId</string>
                <string name="google_api_key" translatable="false">$apiKey</string>
                <string name="gcm_defaultSenderId" translatable="false">$projectNumber</string>
                <string name="project_id" translatable="false">$projectId</string>
            </resources>
        """.trimIndent())
    }
}

// Offline "Hey Baby" keyword model. Downloaded once into the Gradle cache, pinned by SHA-256 on first use
// (or by -PvoskModelSha256), and packaged as assets/model-en-in. Use -PvoskModelZip=/path for offline builds
// and -PvoskModelSkip=true for builds without wake-word support.
val prepareVoskModel by tasks.registering {
    val output = voskAssets
    val cacheDir = File(gradle.gradleUserHomeDir, "caches/personal-agent/vosk")
    outputs.dir(output)
    inputs.property("voskModelZip", voskModelZip.orElse(""))
    inputs.property("voskModelSha256", voskModelSha256.orElse(""))
    inputs.property("voskModelSkip", voskModelSkip.orElse("false"))
    doLast {
        val directory = output.get().asFile
        directory.deleteRecursively()
        if (voskModelSkip.orNull == "true") return@doLast
        val archive = if (voskModelZip.isPresent) file(voskModelZip.get()) else {
            cacheDir.mkdirs()
            val cached = cacheDir.resolve("vosk-model-small-en-in-0.4.zip")
            if (!cached.isFile) {
                val partial = cacheDir.resolve("vosk-model-small-en-in-0.4.zip.part")
                URI(voskModelUrl).toURL().openStream().use { input -> partial.outputStream().use { input.copyTo(it) } }
                require(partial.renameTo(cached)) { "Could not save the downloaded Vosk model." }
            }
            cached
        }
        require(archive.isFile) { "The Vosk model archive is missing: $archive" }
        val digest = MessageDigest.getInstance("SHA-256").let { sha ->
            archive.inputStream().use { input ->
                val buffer = ByteArray(1 shl 16)
                while (true) { val read = input.read(buffer); if (read < 0) break; sha.update(buffer, 0, read) }
            }
            sha.digest().joinToString("") { "%02x".format(it) }
        }
        val pinFile = cacheDir.resolve("vosk-model-small-en-in-0.4.zip.sha256")
        val expected = voskModelSha256.orNull?.lowercase() ?: pinFile.takeIf { it.isFile }?.readText()?.trim()
        if (expected == null) {
            cacheDir.mkdirs()
            pinFile.writeText(digest + "\n")
            println("Pinned Vosk model SHA-256 on first download: $digest")
        } else require(expected == digest) { "Vosk model SHA-256 mismatch: expected $expected, found $digest" }
        val target = directory.resolve("model-en-in")
        project.copy {
            from(project.zipTree(archive))
            into(target)
            includeEmptyDirs = false
            eachFile {
                val segments = relativePath.segments
                if (segments.size < 2) exclude() else relativePath = RelativePath(true, *segments.drop(1).toTypedArray())
            }
        }
        require(target.resolve("am/final.mdl").isFile || target.resolve("conf/model.conf").isFile) { "The Vosk model archive has an unexpected layout." }
        // StorageService re-unpacks the model whenever this marker changes.
        target.resolve("uuid").writeText(digest)
    }
}

// The phone page files travel inside the app, so it opens at once even before the Mac has ever answered.
val preparePhoneShell by tasks.registering(Copy::class) {
    from(rootProject.file("../../public/mobile")) {
        include("index.html", "app.js", "relay.js", "relay-ui.js", "local-store.js", "link-frames.js", "direct-link.js", "app.css", "manifest.webmanifest", "icon.svg")
    }
    from(rootProject.file("../../public/shared")) { include("drawer.js", "drawer.css", "plugins-view.js", "plugins.css", "conversation.js", "conversation.css", "reach.js", "completion-notice.js") }
    from(rootProject.file("../../public/assets/plugins")) {
        include("*.svg")
        into("assets/plugins")
    }
    into(phoneShellAssets.map { it.dir("phone-shell") })
}

tasks.named("preBuild") { dependsOn(prepareFixtureResources, prepareFirebaseResources, prepareVoskModel, preparePhoneShell) }

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("com.google.firebase:firebase-messaging:26.0.2")
    // Scans the Mac's pairing code inside Google Play services: free, and no camera permission.
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
    implementation("com.alphacephei:vosk-android:0.3.47@aar")
    implementation("net.java.dev.jna:jna:5.13.0@aar")
    // The app's own encrypted link to the Mac, so Hey Baby works with the page closed. All Apache-2.0.
    implementation("io.getstream:stream-webrtc-android:1.3.10")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    testImplementation("junit:junit:4.13.2")
    // android.jar only has stubs for org.json, which the unit tests need for real.
    testImplementation("org.json:json:20250517")
}
