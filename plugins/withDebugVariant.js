const fs = require("fs");
const path = require("path");
const { withAppBuildGradle, withDangerousMod } = require("expo/config-plugins");

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

module.exports = function withDebugVariant(config, options = {}) {
  const suffix = options.suffix ?? ".debug";
  const debugAppName = options.appName ?? "CloudGallery Debug";

  // 1. Добавляем applicationIdSuffix ".debug" в buildTypes.debug (идемпотентно)
  config = withAppBuildGradle(config, (cfg) => {
    const contents = cfg.modResults.contents;
    if (
      !/buildTypes\s*\{[\s\S]*?\bdebug\s*\{[^}]*applicationIdSuffix/.test(
        contents,
      )
    ) {
      const pattern = /(buildTypes\s*\{\s*\r?\n\s*debug\s*\{)/;
      if (!pattern.test(contents)) {
        throw new Error(
          "withDebugVariant: не найден блок buildTypes.debug в android/app/build.gradle",
        );
      }
      cfg.modResults.contents = contents.replace(
        pattern,
        `$1\n            applicationIdSuffix "${suffix}"`,
      );
    }
    return cfg;
  });

  // 2. Создаём android/app/src/debug/res/values/strings.xml с отдельным именем
  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const valuesDir = path.join(
        cfg.modRequest.platformProjectRoot,
        "app",
        "src",
        "debug",
        "res",
        "values",
      );
      fs.mkdirSync(valuesDir, { recursive: true });
      const xml = `<resources>\n    <string name="app_name">${escapeXml(debugAppName)}</string>\n</resources>\n`;
      fs.writeFileSync(path.join(valuesDir, "strings.xml"), xml, "utf8");
      return cfg;
    },
  ]);

  return config;
};
