const fs = require('node:fs')
const path = require('node:path')
const { X509Certificate } = require('node:crypto')
const base = require('./app.json').expo

function configure(config, env = process.env) {
  if (env.KOKO_OTA_ENABLED !== '1') {
    if (config.updates?.enabled !== false) throw Error('OTA updates must be explicitly provisioned and signed')
    return config
  }
  const projectId = env.KOKO_EAS_PROJECT_ID
  const certificate = env.KOKO_OTA_CERTIFICATE
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(projectId || '')) throw Error('A valid KOKO_EAS_PROJECT_ID is required')
  if (!certificate) throw Error('KOKO_OTA_CERTIFICATE is required')
  let cert
  try {
    const pem = fs.readFileSync(path.resolve(__dirname, certificate), 'utf8')
    if (!/^\s*-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/.test(pem) || pem.includes('PRIVATE KEY')) throw Error('not a public certificate')
    cert = new X509Certificate(pem)
  } catch { throw Error('A valid OTA public certificate is required') }
  if (cert.publicKey.asymmetricKeyType !== 'rsa' || (cert.publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 || Date.parse(cert.validFrom) > Date.now() || Date.parse(cert.validTo) <= Date.now()) throw Error('OTA certificate must be a currently valid RSA certificate')
  if (config.runtimeVersion?.policy !== 'fingerprint' || config.ios?.runtimeVersion || config.android?.runtimeVersion) throw Error('OTA requires the fingerprint runtime policy without platform overrides')
  if (config.updates?.disableAntiBrickingMeasures || config.updates?.useEmbeddedUpdate === false) throw Error('Unsafe OTA recovery configuration')
  return { ...config, updates: { ...config.updates, enabled: true, url: `https://u.expo.dev/${projectId}`, codeSigningCertificate: certificate, codeSigningMetadata: { keyid: 'main', alg: 'rsa-v1_5-sha256' } }, extra: { ...config.extra, eas: { projectId } } }
}
module.exports = () => configure(base)
module.exports.configure = configure
