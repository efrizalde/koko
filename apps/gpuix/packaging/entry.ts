import path from 'node:path'
const resources = path.resolve(path.dirname(process.execPath), '../Resources')
process.env.KOKO_GPUIX_RESOURCES = resources
process.env.NAPI_RS_NATIVE_LIBRARY_PATH = path.join(resources, `gpuix-native.darwin-${process.arch}.node`)
process.env.KOKO_GPUIX_NATIVE = 'local'
process.env.KOKOD ??= path.resolve(resources, '../MacOS/kokod')
process.env.KOKO_BUNDLED_CLI ??= path.resolve(resources, '../MacOS/bin/koko')
process.env.KOKO_GPUIX_VERSION = (await Bun.file(path.join(resources, 'version')).text()).trim()
await import('../src/main.tsx')
if (process.env.KOKO_GPUIX_NOTIFICATION_TEST === '1') {
  const { notifications } = await import('../src/native/notifications.ts')
  notifications.onClick(id => console.error('[notification click]', id))
  console.error('[notification permission]', await notifications.requestPermission())
  const post = async () => console.error('[notification post]', await notifications.post({id: `package-test-${Date.now()}`, title: 'Koko', body: 'Click to verify the notification callback.'}))
  await post()
}
