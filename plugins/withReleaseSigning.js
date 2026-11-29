const { withAppBuildGradle } = require("expo/config-plugins");

module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    let contents = cfg.modResults.contents;

    if (contents.includes("ANDROID_KEYSTORE_PATH")) {
      return cfg;
    }

    const signingConfigsPattern = /(signingConfigs\s*\{\s*\r?\n)/;
    if (!signingConfigsPattern.test(contents)) {
      throw new Error(
        "withReleaseSigning: не найден блок signingConfigs в android/app/build.gradle",
      );
    }

    const releaseSigningBlock = `        release {
            if (System.getenv("ANDROID_KEYSTORE_PATH")) {
                storeFile file(System.getenv("ANDROID_KEYSTORE_PATH"))
                storePassword System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias System.getenv("ANDROID_KEY_ALIAS")
                keyPassword System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
`;
    contents = contents.replace(
      signingConfigsPattern,
      `$1${releaseSigningBlock}`,
    );

    const releaseBuildTypePattern =
      /(buildTypes\s*\{[\s\S]*?\brelease\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug\b/;
    if (!releaseBuildTypePattern.test(contents)) {
      throw new Error(
        "withReleaseSigning: не найден signingConfig signingConfigs.debug в buildTypes.release",
      );
    }

    contents = contents.replace(
      releaseBuildTypePattern,
      '$1signingConfig System.getenv("ANDROID_KEYSTORE_PATH") ? signingConfigs.release : signingConfigs.debug',
    );

    cfg.modResults.contents = contents;
    return cfg;
  });
};
