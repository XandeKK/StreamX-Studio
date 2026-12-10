import crypto from 'node:crypto'

const KEY_MAP: Record<string, string> = {
  Zokee2OhPh9kugh4: 'Quean4cai9boJa5a',
  Zeechoej4aleeshi: 'ubahjae7goPoodi6',
  Ook7quaiNgiyuhai: 'EQueeGh2kaewa3ch',
  Fq6m2TO2ZeBkRPm9: 'xb6di1NF9EFXHUwb',
  GrRncsoByZmsiT6L: 'NigHYyOD9l4rvAEb',
  '1Dzcc6OjP73LKbtI': 'Y64UVwX5RrIWnOLp',
  N2oLovTIXb0o28Uj: 'ABE7Sj8jh3oPM2ae',
  NTK9aqcLmNFMWrpQ: 'tOcYOap4Ty1l9Jzb',
  '7uUnbD0jMCB9GH32': 'lzCQ6QBTnLpB0zMF',
  Ohi7eTRBpkAuML0l: 'kExe29N2sLFrHGqu',
  OLzu7QlySkG2fVRn: 'CsovScFH9VirSJ4Z',
}

const DEFAULT_PKEY = 'Zokee2OhPh9kugh4'
const DEFAULT_KEY = KEY_MAP[DEFAULT_PKEY]
const FALLBACK_PKEY_V2 = 'Fq6m2TO2ZeBkRPm9'

const ROOM_REGEX = /^https?:\/\/(?:[\w-]+\.)?(?:stripchat\.com|stripol\.com|xlivesex\.com|stripchats\.io)\/([^/?#]+)/i
const DIRECT_CDN_REGEX = /^https?:\/\/[^?]*\.doppiocdn\.(?:com|org|live|net|media)\/.*\.m3u8/i

const BASE_URLS = [
  'https://zh.xlivesex.com',
  'https://zh.stripchats.io',
  'https://zh.stripol.com',
  'https://zh.stripchat.com',
  'https://stripchat.com',
]

export type StripchatVariant = {
  name: string
  url: string
  mode: 'v1' | 'v2'
  resolution?: string
  bandwidth?: number
}

export type StripchatResolveResult = {
  username?: string
  uid?: string
  qualities: string[]
  variants: Record<string, StripchatVariant>
}

export function isStripchatUrl(url: string): boolean {
  return ROOM_REGEX.test(url.trim()) || DIRECT_CDN_REGEX.test(url.trim())
}

function padBase64(input: string): string {
  const rem = input.length % 4
  return rem === 0 ? input : input + '='.repeat(4 - rem)
}

function xorSha256(data: Buffer, key: string): string {
  const keyHash = crypto.createHash('sha256').update(key, 'utf8').digest()
  const out = Buffer.allocUnsafe(data.length)
  for (let i = 0; i < data.length; i++) {
    out[i] = data[i] ^ keyHash[i % 32]
  }
  return out.toString('utf8')
}

export function decodeMouflonV1(enc: string, key: string): string {
  const data = Buffer.from(padBase64(enc.trim()), 'base64')
  return xorSha256(data, key)
}

export function decodeMouflonV2(encrypted: string, keyV2: string): string {
  try {
    const reversed = encrypted.split('').reverse().join('')
    const data = Buffer.from(padBase64(reversed), 'base64')
    return xorSha256(data, keyV2)
  } catch {
    return encrypted
  }
}

function getPkeyV1(text: string): string {
  const m = text.match(/#EXT-X-MOUFLON:PSCH:(?:v1|v2):([^\s,]+)/)
  const pkey = m ? m[1] : DEFAULT_PKEY
  return pkey in KEY_MAP ? pkey : DEFAULT_PKEY
}

function getPkeyV2(text: string, streamUrl: string): string {
  const m = text.match(/#EXT-X-MOUFLON:PSCH:v2:([^\s,]+)/)
  let extracted = m ? m[1] : null
  if (!extracted) {
    const urlMatch = streamUrl.match(/[?&]pkey=([^&]+)/)
    if (urlMatch) extracted = urlMatch[1]
  }
  return extracted && extracted in KEY_MAP ? extracted : FALLBACK_PKEY_V2
}

function sanitizeUrlPkey(url: string): string {
  const m = url.match(/([?&]pkey=)([^&]+)/)
  if (m && !(m[2] in KEY_MAP)) {
    return url.replace(`pkey=${m[2]}`, `pkey=${FALLBACK_PKEY_V2}`)
  }
  return url
}

function resolveRelativeUri(baseUrl: string, target: string): string {
  if (/^https?:\/\//i.test(target)) return target
  try {
    return new URL(target, baseUrl).toString()
  } catch {
    return target
  }
}

function isLlHlsPartTag(line: string): boolean {
  return (
    line.startsWith('#EXT-X-PART:') ||
    line.startsWith('#EXT-X-PART-INF:') ||
    line.startsWith('#EXT-X-PRELOAD-HINT:') ||
    line.startsWith('#EXT-X-SERVER-CONTROL:') ||
    line.startsWith('#EXT-X-RENDITION-REPORT:')
  )
}

export function decryptMouflonPlaylist(playlistText: string, playlistUrl: string, mode?: 'v1' | 'v2'): string {
  const effectiveMode = mode || (playlistText.includes('#EXT-X-MOUFLON:URI:') ? 'v2' : 'v1')
  const lines = playlistText.split(/\r?\n/)
  const out: string[] = []

  if (effectiveMode === 'v2') {
    const pkey = getPkeyV2(playlistText, playlistUrl)
    const keyV2 = KEY_MAP[pkey] || KEY_MAP[FALLBACK_PKEY_V2]

    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (isLlHlsPartTag(line)) {
        i++
        continue
      }
      if (line.startsWith('#EXT-X-MOUFLON:URI:')) {
        const mouflonUri = line.slice('#EXT-X-MOUFLON:URI:'.length).trim()
        const match = mouflonUri.match(/_([A-Za-z0-9+/=]{10,})/)
        if (match) {
          const token = match[1]
          const decrypted = decodeMouflonV2(token, keyV2)
          const realUri = mouflonUri.replace(token, decrypted)
          out.push(resolveRelativeUri(playlistUrl, realUri))
          i += 2
          continue
        }
      }
      if (line.startsWith('#EXT-X-MAP:')) {
        out.push(
          line.replace(/URI="([^"]+)"/, (_all, uri) => `URI="${resolveRelativeUri(playlistUrl, uri)}"`)
        )
      } else if (line && !line.startsWith('#')) {
        out.push(resolveRelativeUri(playlistUrl, line.trim()))
      } else {
        out.push(line)
      }
      i++
    }
  } else {
    const pkey = getPkeyV1(playlistText)
    const keyV1 = KEY_MAP[pkey] || DEFAULT_KEY

    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (isLlHlsPartTag(line)) {
        i++
        continue
      }
      if (line.startsWith('#EXT-X-MOUFLON:FILE:')) {
        const enc = line.slice('#EXT-X-MOUFLON:FILE:'.length).trim()
        const real = decodeMouflonV1(enc, keyV1)
        out.push('#DECRYPTED')
        if (i + 1 < lines.length) {
          out.push(resolveRelativeUri(playlistUrl, real))
        }
        i += 2
        continue
      }
      if (line.startsWith('#EXT-X-MAP:')) {
        out.push(
          line.replace(/URI="([^"]+)"/, (_all, uri) => `URI="${resolveRelativeUri(playlistUrl, uri)}"`)
        )
      } else if (line && !line.startsWith('#')) {
        out.push(resolveRelativeUri(playlistUrl, line.trim()))
      } else {
        out.push(line)
      }
      i++
    }
  }

  return out.join('\n')
}

async function fetchTextWithTimeout(url: string, headers: Record<string, string> = {}, timeoutMs = 10000): Promise<{ status: number; text: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' })
    const text = await res.text()
    return { status: res.status, text }
  } finally {
    clearTimeout(timer)
  }
}

function parseMasterVariants(masterUrl: string, masterText: string): { name: string; url: string; resolution?: string; bandwidth?: number }[] {
  const lines = masterText.split(/\r?\n/).map((l) => l.trim())
  const results: { name: string; url: string; resolution?: string; bandwidth?: number }[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue
    const nextUri = lines.slice(i + 1).find((l) => l.length > 0 && !l.startsWith('#'))
    if (!nextUri) continue

    const resMatch = line.match(/RESOLUTION=(\d+x(\d+))/i)
    const bwMatch = line.match(/BANDWIDTH=(\d+)/i)
    const nameMatch = line.match(/NAME="([^"]+)"/i)
    const resolution = resMatch ? resMatch[1] : undefined
    const height = resMatch ? `${resMatch[2]}p` : undefined
    const bandwidth = bwMatch ? Number(bwMatch[1]) : undefined
    const baseName = nameMatch ? nameMatch[1] : height || (bandwidth ? `${Math.round(bandwidth / 1000)}k` : `stream_${results.length + 1}`)
    const variantUrl = sanitizeUrlPkey(resolveRelativeUri(masterUrl, nextUri))
    results.push({ name: baseName, url: variantUrl, resolution, bandwidth })
  }

  // Sort by bandwidth/resolution descending
  results.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))
  return results
}

function randomUniq(len = 16): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let out = ''
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)]
  }
  return out
}

export async function resolveStripchatStream(url: string): Promise<StripchatResolveResult> {
  const trimmed = url.trim()
  const browserHeaders: Record<string, string> = {
    Referer: trimmed,
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'x-device-info': '{"t":"webMobile","v":"1.0","ui":24631221}',
  }

  // 1. Direct doppiocdn .m3u8 mode
  if (DIRECT_CDN_REGEX.test(trimmed)) {
    const targetUrl = sanitizeUrlPkey(trimmed)
    const { status, text } = await fetchTextWithTimeout(targetUrl, browserHeaders, 10000)
    if (status < 200 || status >= 300) {
      throw new Error(`CDN playlist responded with HTTP ${status}.`)
    }
    if (text.includes('#EXT-X-STREAM-INF')) {
      return await buildVariantsFromMaster(targetUrl, text, browserHeaders)
    }
    const mode: 'v1' | 'v2' = text.includes('#EXT-X-MOUFLON:URI:') ? 'v2' : 'v1'
    const single: StripchatVariant = { name: 'best', url: targetUrl, mode }
    return {
      qualities: ['best', 'live'],
      variants: { best: single, live: single },
    }
  }

  // 2. Room page mode
  const match = trimmed.match(ROOM_REGEX)
  if (!match) {
    throw new Error('Invalid Stripchat room URL.')
  }
  const username = match[1]
  let lastError = 'All Stripchat API mirror nodes failed or were blocked by Cloudflare.'

  for (const baseUrl of BASE_URLS) {
    const uniq = randomUniq(16)
    try {
      const userIdUrl = `${baseUrl}/api/front/users/user-ids/${encodeURIComponent(username)}?${uniq}`
      const idRes = await fetchTextWithTimeout(userIdUrl, browserHeaders, 10000)
      if (idRes.status !== 200) {
        lastError = `Node ${baseUrl} returned HTTP ${idRes.status} while looking up user.`
        continue
      }
      const userIdData = JSON.parse(idRes.text || '{}')
      const modelId = userIdData?.id
      if (!modelId) {
        lastError = `Channel "${username}" was not found.`
        continue
      }

      const camApi = `${baseUrl}/api/front/v2/models/${modelId}/cam?timezoneOffset=0&triggerRequest=loadCam&uniq=${uniq}`
      const camRes = await fetchTextWithTimeout(camApi, browserHeaders, 10000)
      if (camRes.status !== 200) {
        lastError = `Node ${baseUrl} cam API returned HTTP ${camRes.status}.`
        continue
      }

      const data = JSON.parse(camRes.text || '{}')
      const cam = data?.cam || {}
      const userData = data?.user || {}
      const uid = String(userData?.user?.id || userData?.id || '')

      if (!uid || cam?.show || !cam?.isCamAvailable) {
        throw new Error(`Channel "${username}" is currently offline or in a private show.`)
      }

      const cdnHosts = [
        'https://edge-hls.doppiocdn.com',
        'https://edge-hls.doppiocdn.org',
        'https://edge-hls.doppiocdn.net',
        'https://edge-hls.doppiocdn.live',
      ]
      let autoUrl = ''
      let autoText = ''
      for (const cdn of cdnHosts) {
        const candidate = `${cdn}/hls/${uid}/master/${uid}_auto.m3u8`
        const autoRes = await fetchTextWithTimeout(candidate, browserHeaders, 8000)
        if (autoRes.status >= 200 && autoRes.status < 300 && !autoRes.text.includes('#EXT-X-MOUFLON-ADVERT')) {
          autoUrl = candidate
          autoText = autoRes.text
          break
        }
      }
      if (!autoUrl) {
        throw new Error(`Channel "${username}" has no active HLS stream right now (offline or WebRTC-only).`)
      }

      const pkeyMatch = autoText.match(/#EXT-X-MOUFLON:PSCH:v2:([^\s]+)/)
      let pkey = pkeyMatch ? pkeyMatch[1] : DEFAULT_PKEY
      if (!(pkey in KEY_MAP)) {
        pkey = FALLBACK_PKEY_V2
      }

      const masterUrl = `${autoUrl}?psch=v2&pkey=${encodeURIComponent(pkey)}&_HLS_msn=1&_HLS_part=0`
      const masterRes = await fetchTextWithTimeout(masterUrl, browserHeaders, 10000)
      if (masterRes.status < 200 || masterRes.status >= 300) {
        throw new Error(`Variant HLS playlist returned HTTP ${masterRes.status}.`)
      }

      const resolved = await buildVariantsFromMaster(masterUrl, masterRes.text, browserHeaders)
      return { ...resolved, username, uid }
    } catch (err: any) {
      const msg = err?.message || String(err)
      // If we confirmed the channel is offline/private/has no HLS, stop immediately rather than blaming Cloudflare
      if (
        msg.includes('currently offline') ||
        msg.includes('private show') ||
        msg.includes('no active HLS stream')
      ) {
        throw err
      }
      lastError = msg
    }
  }

  throw new Error(lastError)
}

async function buildVariantsFromMaster(
  masterUrl: string,
  masterText: string,
  headers: Record<string, string>
): Promise<StripchatResolveResult> {
  const parsed = parseMasterVariants(masterUrl, masterText)
  if (!parsed.length) {
    throw new Error('No playable HLS variants found in master playlist.')
  }

  const variants: Record<string, StripchatVariant> = {}
  const qualityNames: string[] = []

  // Detect v1 vs v2 once on the top variant (and verify others lazily if needed)
  let detectedMode: 'v1' | 'v2' = 'v2'
  try {
    const sample = await fetchTextWithTimeout(parsed[0].url, headers, 8000)
    detectedMode = sample.text.includes('#EXT-X-MOUFLON:URI:') ? 'v2' : 'v1'
  } catch {
    detectedMode = 'v2'
  }

  for (const item of parsed) {
    let key = item.name
    if (variants[key]) {
      key = `${key}_${Math.round((item.bandwidth || 0) / 1000)}k`
    }
    variants[key] = {
      name: key,
      url: item.url,
      mode: detectedMode,
      resolution: item.resolution,
      bandwidth: item.bandwidth,
    }
    qualityNames.push(key)
  }

  const bestVariant = variants[qualityNames[0]]
  const worstVariant = variants[qualityNames[qualityNames.length - 1]]
  variants['best'] = bestVariant
  variants['worst'] = worstVariant

  return {
    qualities: ['best', ...qualityNames, 'worst'].filter((q, idx, arr) => arr.indexOf(q) === idx),
    variants,
  }
}

export function selectStripchatVariant(resolved: StripchatResolveResult, requestedQuality: string): StripchatVariant {
  const q = (requestedQuality || 'best').trim()
  if (resolved.variants[q]) return resolved.variants[q]
  const normalized = q.toLowerCase().replace(/p$/, '')
  const matchedKey = Object.keys(resolved.variants).find((k) => k.toLowerCase().includes(normalized))
  if (matchedKey) return resolved.variants[matchedKey]
  return resolved.variants['best'] || Object.values(resolved.variants)[0]
}
