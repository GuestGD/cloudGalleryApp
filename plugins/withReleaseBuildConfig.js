const { withGradleProperties } = require("expo/config-plugins");

/**
 * Переносит ручную правку `android/gradle.properties` в декларативный конфиг Expo.
 *
 * Папка `android/` в `.gitignore`, поэтому на новом ПК она восстанавливается из
 * `npx expo prebuild --platform android`. Сравнение текущего `android/gradle.properties`
 * со стандартным шаблоном Expo SDK 58 (node_modules/expo/template.tgz) показало:
 *
 * - `org.gradle.jvmargs=-Xmx2048m -XX:MaxMetaspaceSize=512m`,
 *   `android.enableMinifyInReleaseBuilds=true`, `org.gradle.parallel=true`,
 *   `newArchEnabled=true`, `hermesEnabled=true`, `edgeToEdgeEnabled=true` и прочие
 *   уже являются значениями по умолчанию шаблона Expo — восстанавливаются prebuild'ом
 *   автоматически, переносить не требуется.
 * - `android.enableMinifyInReleaseBuilds=true` дополнительно зафиксировано в app.json
 *   через плагин `expo-build-properties`.
 * - Единственное действительно ручное отличие, которого нет в шаблоне:
 *   `expo.inlineModules.watchedDirectories=[]` в конце gradle.properties.
 *   Expo его не восстанавливает — прописываем здесь декларативно.
 */
module.exports = function withReleaseBuildConfig(config) {
  return withGradleProperties(config, (props) => {
    const key = "expo.inlineModules.watchedDirectories";
    const existing = props.modResults.findIndex(
      (p) => p.type === "property" && p.key === key,
    );

    const property = { type: "property", key, value: "[]" };

    if (existing >= 0) {
      props.modResults[existing] = property;
    } else {
      props.modResults.push(property);
    }

    return props;
  });
};
