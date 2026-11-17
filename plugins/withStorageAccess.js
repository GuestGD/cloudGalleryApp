const { withAndroidManifest, AndroidConfig } = require("expo/config-plugins");

module.exports = function withStorageAccess(config) {
  return withAndroidManifest(config, (cfg) => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(
      cfg.modResults,
    );
    app.$["android:requestLegacyExternalStorage"] = "true";
    return cfg;
  });
};
