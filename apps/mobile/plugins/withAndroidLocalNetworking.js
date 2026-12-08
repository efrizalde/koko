// Daemons are reached over TLS (HTTPS/WSS) or an encrypted overlay; Android release
// builds block arbitrary cleartext traffic by default and permit cleartext only for
// explicit local/Tailscale/mDNS scopes via network_security_config.xml.
// Note: Android's <domain-config> supports hostnames (localhost, *.ts.net, *.local, *.lan)
// and single loopback literals, not IP CIDR ranges (e.g., raw 100.64.x.x / 192.168.x.x).
const fs = require("node:fs");
const path = require("node:path");
const { withAndroidManifest, withDangerousMod } = require("expo/config-plugins");

const NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="false" />
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">localhost</domain>
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">10.0.2.2</domain>
    <domain includeSubdomains="true">ts.net</domain>
    <domain includeSubdomains="true">local</domain>
    <domain includeSubdomains="true">lan</domain>
  </domain-config>
</network-security-config>
`;

function withAndroidLocalNetworking(config) {
  config = withAndroidManifest(config, (config) => {
    const application = config.modResults.manifest.application?.[0];
    if (!application) throw new Error("Android application manifest is missing");
    application.$["android:usesCleartextTraffic"] = "false";
    application.$["android:networkSecurityConfig"] = "@xml/network_security_config";
    return config;
  });
  return withDangerousMod(config, [
    "android",
    async (config) => {
      const xmlDir = path.join(config.modRequest.platformProjectRoot, "app", "src", "main", "res", "xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "network_security_config.xml"), NETWORK_SECURITY_CONFIG_XML, "utf8");
      return config;
    },
  ]);
}

withAndroidLocalNetworking.NETWORK_SECURITY_CONFIG_XML = NETWORK_SECURITY_CONFIG_XML;
module.exports = withAndroidLocalNetworking;
