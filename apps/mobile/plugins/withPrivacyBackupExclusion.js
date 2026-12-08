// Excludes local SQLite transcript caches and offline JSON caches from cloud/device backups
// on Android (allowBackup=false + data_extraction_rules.xml) and iOS (NSURLIsExcludedFromBackupKey).
const fs = require("node:fs");
const path = require("node:path");
const { withAndroidManifest, withAppDelegate, withDangerousMod } = require("expo/config-plugins");

const DATA_EXTRACTION_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
    <exclude domain="root" path="." />
    <exclude domain="file" path="." />
    <exclude domain="database" path="." />
    <exclude domain="sharedpref" path="." />
    <exclude domain="external" path="." />
  </cloud-backup>
  <device-transfer>
    <exclude domain="root" path="." />
    <exclude domain="file" path="." />
    <exclude domain="database" path="." />
    <exclude domain="sharedpref" path="." />
    <exclude domain="external" path="." />
  </device-transfer>
</data-extraction-rules>
`;

const IOS_BACKUP_EXCLUSION_HELPER = `
  private func excludeCachesFromBackup() {
    let fm = FileManager.default
    var targets: [URL] = []
    if let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first {
      targets.append(docs)
      targets.append(docs.appendingPathComponent("SQLite", isDirectory: true))
    }
    if let support = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
      targets.append(support)
    }
    for url in targets where fm.fileExists(atPath: url.path) {
      var target = url
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      try? target.setResourceValues(values)
    }
  }
`;

function patchIosBackupExclusion(contents) {
  if (contents.includes("excludeCachesFromBackup()")) return contents;
  const launchEnd = /    return super\.application\(application, didFinishLaunchingWithOptions: launchOptions\)\r?\n  \}/;
  if (!launchEnd.test(contents)) {
    throw new Error("withPrivacyBackupExclusion: AppDelegate didFinishLaunchingWithOptions return statement not found.");
  }
  return contents.replace(launchEnd, `    excludeCachesFromBackup()\n$&\n${IOS_BACKUP_EXCLUSION_HELPER}`);
}

function withPrivacyBackupExclusion(config) {
  config = withAndroidManifest(config, (config) => {
    const application = config.modResults.manifest.application?.[0];
    if (!application) throw new Error("Android application manifest is missing");
    application.$["android:allowBackup"] = "false";
    application.$["android:fullBackupContent"] = "false";
    application.$["android:dataExtractionRules"] = "@xml/data_extraction_rules";
    return config;
  });
  config = withDangerousMod(config, [
    "android",
    async (config) => {
      const xmlDir = path.join(config.modRequest.platformProjectRoot, "app", "src", "main", "res", "xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "data_extraction_rules.xml"), DATA_EXTRACTION_RULES_XML, "utf8");
      return config;
    },
  ]);
  return withAppDelegate(config, (config) => {
    if (config.modResults.language !== "swift") {
      throw new Error("withPrivacyBackupExclusion requires a Swift AppDelegate.");
    }
    config.modResults.contents = patchIosBackupExclusion(config.modResults.contents);
    return config;
  });
}

withPrivacyBackupExclusion.DATA_EXTRACTION_RULES_XML = DATA_EXTRACTION_RULES_XML;
withPrivacyBackupExclusion.patchIosBackupExclusion = patchIosBackupExclusion;
module.exports = withPrivacyBackupExclusion;
