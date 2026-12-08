// Configure Android release signing from KOKO_ANDROID_KEYSTORE_* environment or
// Gradle properties during `expo prebuild`, falling back to the debug keystore
// for local unsigned development builds.
const { withAppBuildGradle } = require("expo/config-plugins");

const RELEASE_SIGNING_BLOCK = `        release {
            def ksPath = System.getenv("KOKO_ANDROID_KEYSTORE_PATH") ?: findProperty("KOKO_ANDROID_KEYSTORE_PATH")
            if (ksPath) {
                storeFile file(ksPath)
                storePassword(System.getenv("KOKO_ANDROID_KEYSTORE_PASSWORD") ?: findProperty("KOKO_ANDROID_KEYSTORE_PASSWORD") ?: "")
                keyAlias(System.getenv("KOKO_ANDROID_KEY_ALIAS") ?: findProperty("KOKO_ANDROID_KEY_ALIAS") ?: "")
                keyPassword(System.getenv("KOKO_ANDROID_KEY_PASSWORD") ?: findProperty("KOKO_ANDROID_KEY_PASSWORD") ?: "")
            }
        }`;

function applyReleaseSigning(contents) {
  let out = contents;
  if (!out.includes('KOKO_ANDROID_KEYSTORE_PATH')) {
    const debugBlockPattern = /(signingConfigs\s*\{\s*debug\s*\{[\s\S]*?\n\s*\})/;
    if (!debugBlockPattern.test(out)) {
      throw new Error("Could not locate signingConfigs.debug block in android/app/build.gradle");
    }
    out = out.replace(debugBlockPattern, `$1\n${RELEASE_SIGNING_BLOCK}`);
  }

  const releaseSigningLine = /(buildTypes\s*\{[\s\S]*?\brelease\s*\{[^{}]*?)signingConfig\s+signingConfigs\.debug/;
  if (releaseSigningLine.test(out)) {
    out = out.replace(
      releaseSigningLine,
      '$1signingConfig((System.getenv("KOKO_ANDROID_KEYSTORE_PATH") ?: findProperty("KOKO_ANDROID_KEYSTORE_PATH")) ? signingConfigs.release : signingConfigs.debug)',
    );
  }
  return out;
}

function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (config) => {
    if (config.modResults.language !== "groovy") {
      throw new Error(`Unsupported build.gradle language: ${config.modResults.language}`);
    }
    config.modResults.contents = applyReleaseSigning(config.modResults.contents);
    return config;
  });
}

withAndroidReleaseSigning.applyReleaseSigning = applyReleaseSigning;
module.exports = withAndroidReleaseSigning;
