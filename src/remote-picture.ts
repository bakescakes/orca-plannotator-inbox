// Downloads a repository icon Orca shows from the web (a GitHub avatar, `https://github.com/<owner>.png`,
// which redirects to avatars.githubusercontent.com), so an Inbox project can show the same picture.
// Only the hosts Orca's own icons come from (GitHub pictures and Google's favicon service, with the
// hosts they redirect to), over https, without credentials, a few redirects (each checked the same
// way), at most `maxBytes`, inside the caller's time limit. Any other URL is never requested, so a
// redirect cannot reach this computer or its network. The caller checks the bytes like any image.

export type FetchedImage = { bytes: Uint8Array; contentType: string | null }
/** Downloads one image; throws RemoteImageError (or any error) when it cannot. */
export type ImageFetch = (url: string, timeoutMs: number) => Promise<FetchedImage>

export type RemoteImageReason = 'not-allowed' | 'redirects' | 'too-big' | 'unavailable'

export class RemoteImageError extends Error {
  readonly reason: RemoteImageReason
  constructor(reason: RemoteImageReason, message: string) {
    super(message)
    this.reason = reason
  }
}

const MAX_REDIRECTS = 3

/** Where Orca's repository icons come from: `https://github.com/<owner>.png` and Google's favicons. */
function allowedHost(host: string): boolean {
  return (
    host === 'github.com' ||
    host.endsWith('.githubusercontent.com') ||
    host === 'www.google.com' ||
    host.endsWith('.gstatic.com')
  )
}

/** The URL to download for an icon `src`, or null when this plugin will not download it. */
export function remoteImageUrl(src: string, base?: URL): URL | null {
  let url: URL
  try {
    url = new URL(src, base)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null
  return allowedHost(url.hostname.toLowerCase()) ? url : null
}

export function createImageFetch(maxBytes: number, fetchImpl: typeof fetch = fetch): ImageFetch {
  return async (src, timeoutMs) => {
    let url = remoteImageUrl(src)
    if (url === null) throw new RemoteImageError('not-allowed', 'Only an https image from GitHub or Google is downloaded.')
    const signal = AbortSignal.timeout(Math.max(1, timeoutMs))
    for (let hop = 0; ; hop += 1) {
      let response: Response
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          headers: { accept: 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml;q=0.5' },
          credentials: 'omit',
          redirect: 'manual',
          signal
        })
      } catch {
        throw new RemoteImageError('unavailable', 'The image did not download.')
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        await response.body?.cancel().catch(() => undefined)
        if (location === null || hop >= MAX_REDIRECTS) throw new RemoteImageError('redirects', 'The image redirects too often.')
        const next = remoteImageUrl(location, url)
        if (next === null) throw new RemoteImageError('not-allowed', 'The image redirects somewhere this plugin does not download from.')
        url = next
        continue
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined)
        throw new RemoteImageError('unavailable', `The image server answered ${response.status}.`)
      }
      const declared = Number(response.headers.get('content-length') ?? '0')
      if (declared > maxBytes) {
        await response.body?.cancel().catch(() => undefined)
        throw new RemoteImageError('too-big', 'The image is too large.')
      }
      return { bytes: await readCapped(response, maxBytes), contentType: response.headers.get('content-type') }
    }
  }
}

/** The body, refused as soon as it passes `maxBytes` (a missing or wrong length header is not trusted). */
async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new RemoteImageError('too-big', 'The image is too large.')
      }
      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof RemoteImageError) throw error
    throw new RemoteImageError('unavailable', 'The image download broke off.')
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.byteLength
  }
  return bytes
}
