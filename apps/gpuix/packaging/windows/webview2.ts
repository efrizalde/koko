// Microsoft's Evergreen WebView2 Runtime bootstrapper for the installer (`scripts/package-windows.ts`,
// `installer.nsi` `InstallWebView2`), kept apart so CI can fetch and check it on its own:
//
//   bun packaging/windows/webview2.ts [--cache <dir>]     fetch (or reuse) the pinned bootstrapper and check it
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Microsoft's permanent link to the current bootstrapper (`MicrosoftEdgeWebview2Setup.exe`). The file behind it changes. */
export const WEBVIEW2_BOOTSTRAPPER_URL = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703'

/**
 * The last bootstrapper checked into the repo, pinned by content. Microsoft replaces the file behind the permanent
 * link without notice, so packaging fetches fresh first: a rotated file is accepted only on Windows after its
 * Authenticode signature proves Microsoft signed it, and the build warns with the new pin to record here. The pinned
 * copy stays the offline fallback. Never ship a file that is neither pinned nor Microsoft-signed.
 */
export const WEBVIEW2_BOOTSTRAPPER = { sha256: '8d44f412d5e751fa5b8c894c4454897f575a9be2872d6a50a50df41bf9639309', size: 2_001_120 }

/** Its Authenticode signer: Microsoft Corporation, issued by a Microsoft Code Signing PCA. */
export const WEBVIEW2_SIGNER = {
  subject: 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US',
  // The 2024 PCA's name has no L= or S= (seen on windows-2022, 2026-10-26); the older PCAs' do.
  issuer: /^CN=Microsoft Code Signing PCA( \d{4})?, O=Microsoft Corporation(, L=Redmond, S=Washington)?, C=US$/,
}

/** SHA-256 and size of a candidate, and whether they are the pinned ones. */
export function pinned(bytes: Uint8Array, pin = WEBVIEW2_BOOTSTRAPPER) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { sha256, size: bytes.length, ok: sha256 === pin.sha256 && bytes.length === pin.size }
}

/** Whether `Get-AuthenticodeSignature` output (`status|subject|issuer`) is a valid Microsoft signature. */
export function signerMatches(output: string, signer = WEBVIEW2_SIGNER) {
  const [status, subject, issuer] = output.trim().split('|')
  return status === 'Valid' && subject === signer.subject && !!issuer && signer.issuer.test(issuer)
}

/** Where a checked bootstrapper is kept between builds, named by its hash. */
export function defaultCache(platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env, home = os.homedir()) {
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = platform === 'win32' ? env.LOCALAPPDATA || p.join(home, 'AppData', 'Local')
    : platform === 'darwin' ? p.join(home, 'Library', 'Caches') : env.XDG_CACHE_HOME || p.join(home, '.cache')
  return p.join(base, 'koko-gpuix-packaging')
}

/**
 * Whether a fresh download may ship: the pinned file, or a rotated one whose Authenticode signature is valid and
 * Microsoft's (`signerOutput` from `Get-AuthenticodeSignature`, Windows only) and whose size is sane for a
 * bootstrapper. Anything else is refused, so a rotation can never silently break or poison the installer.
 */
export function acceptedDownload(bytes: Uint8Array, signerOutput?: string) {
  const check = pinned(bytes)
  if (check.ok) return { ...check, rotated: false }
  const sane = bytes.length > 500_000 && bytes.length < 10_000_000
  return { ...check, rotated: sane && !!signerOutput && signerMatches(signerOutput) }
}

function signature(file: string) {
  const script = `$s = Get-AuthenticodeSignature -LiteralPath '${file.replaceAll("'", "''")}'; Write-Output ("{0}|{1}|{2}" -f $s.Status, $s.SignerCertificate.Subject, $s.SignerCertificate.Issuer)`
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
}

/**
 * The WebView2 bootstrapper (about 2 MB; it downloads the runtime), for machines without the runtime. Microsoft's
 * redistribution terms allow shipping it. `given` is a copy to use and must be the pinned file. Otherwise the current
 * file is fetched fresh first, so a Microsoft rotation is picked up in the same build: the pinned file ships as is, a
 * rotated file ships only when `verify` (Windows) proves its Authenticode signature is valid and Microsoft's, with a
 * warning naming the new pin. If the fetch fails, the cached pinned copy is the fallback. Returns the checked file.
 */
export async function webView2Bootstrapper({ given, verify, cache = defaultCache() }: { given?: string; verify: boolean; cache?: string }): Promise<string> {
  const pinnedCache = path.join(cache, `MicrosoftEdgeWebview2Setup-${WEBVIEW2_BOOTSTRAPPER.sha256.slice(0, 16)}.exe`)
  if (given) {
    const file = path.resolve(given)
    const check = pinned(readFileSync(file))
    if (!check.ok) throw Error(`${file} is not the pinned WebView2 bootstrapper (SHA-256 ${check.sha256}, ${check.size} bytes; pinned ${WEBVIEW2_BOOTSTRAPPER.sha256})`)
    if (verify && !signerMatches(signature(file))) throw Error(`${file} is not signed by Microsoft`)
    console.log(`WebView2 bootstrapper: ${file} (${check.size} bytes, SHA-256 ${check.sha256})`)
    return file
  }
  let bytes: Uint8Array | undefined
  try {
    const response = await fetch(WEBVIEW2_BOOTSTRAPPER_URL)
    if (!response.ok) throw Error(`download failed (${response.status})`)
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    if (existsSync(pinnedCache) && pinned(readFileSync(pinnedCache)).ok) {
      console.log(`WebView2 bootstrapper: fetch failed (${error instanceof Error ? error.message : error}), using the cached pinned copy`)
      bytes = undefined
    } else {
      throw Error(`Could not download the WebView2 bootstrapper (${error instanceof Error ? error.message : error}). Pass --webview2-bootstrapper <file>, or --no-webview2-bootstrapper`)
    }
  }
  if (!bytes) {
    if (verify && !signerMatches(signature(pinnedCache))) throw Error(`${pinnedCache} is not signed by Microsoft`)
    console.log(`WebView2 bootstrapper: ${pinnedCache} (pinned, SHA-256 ${WEBVIEW2_BOOTSTRAPPER.sha256})`)
    return pinnedCache
  }
  mkdirSync(cache, { recursive: true })
  const part = path.join(cache, `MicrosoftEdgeWebview2Setup-${Date.now()}.part`)
  writeFileSync(part, bytes)
  const check = pinned(bytes)
  const signerOutput = verify ? signature(part) : undefined
  const accepted = acceptedDownload(bytes, signerOutput)
  if (!check.ok && !accepted.rotated) {
    throw Error(`Microsoft's WebView2 bootstrapper changed and the new file could not be accepted: downloaded SHA-256 ${check.sha256}, ${check.size} bytes; `
      + `pinned SHA-256 ${WEBVIEW2_BOOTSTRAPPER.sha256}, ${WEBVIEW2_BOOTSTRAPPER.size} bytes. `
      + (verify ? `Its signature did not verify as Microsoft's (${signerOutput?.trim()}). ` : 'Accepting a rotated bootstrapper needs the Windows signature check. ')
      + 'Refusing to package an unchecked bootstrapper.')
  }
  const file = path.join(cache, `MicrosoftEdgeWebview2Setup-${check.sha256.slice(0, 16)}.exe`)
  renameSync(part, file)
  if (accepted.rotated) {
    console.log(`WebView2 bootstrapper rotated and accepted after Microsoft signature check. Update the pin to: WEBVIEW2_BOOTSTRAPPER = { sha256: '${check.sha256}', size: ${check.size} }`)
  }
  console.log(`WebView2 bootstrapper: ${file} (${check.size} bytes, SHA-256 ${check.sha256})`)
  return file
}

if (import.meta.main) {
  const flag = (name: string) => { const at = process.argv.indexOf(name); return at >= 0 ? process.argv[at + 1] : undefined }
  const cache = flag('--cache') ?? defaultCache()
  if (process.argv.includes('--accept')) {
    // A new bootstrapper from Microsoft: download it, require Microsoft's signature, print what to pin.
    if (process.platform !== 'win32') throw Error('Run --accept on Windows: the signature check needs Get-AuthenticodeSignature')
    const response = await fetch(WEBVIEW2_BOOTSTRAPPER_URL)
    if (!response.ok) throw Error(`Could not download the WebView2 bootstrapper (${response.status})`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    const file = path.join(os.tmpdir(), `MicrosoftEdgeWebview2Setup-${Date.now()}.exe`)
    writeFileSync(file, bytes)
    const output = signature(file)
    if (!signerMatches(output)) throw Error(`The download is not signed by Microsoft (${output.trim()})`)
    const { sha256, size } = pinned(bytes)
    console.log(`signed: ${output.trim()}\nWEBVIEW2_BOOTSTRAPPER = { sha256: '${sha256}', size: ${size} }`)
  } else {
    await webView2Bootstrapper({ verify: process.platform === 'win32', cache })
  }
}
