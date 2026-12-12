/**
 * Recognizes the audio containers models accept (WAV, MP3, Ogg Opus/Vorbis, M4A/MP4, WebM)
 * and reads a clip's duration from its headers, without decoding. Mirrors the .NET
 * `Foxwarm.Audio.AudioClip` used by Main and the .NET Node.
 */

export type AudioMimeType = 'audio/wav' | 'audio/mpeg' | 'audio/ogg' | 'audio/mp4' | 'audio/webm'

export interface AudioProbe { mimeType: AudioMimeType; durationMs?: number }

/** Raw bytes that fit the 50 MiB data-URL ceiling once base64-encoded. */
export const AUDIO_MAX_CLIP_BYTES = 37 * 1024 * 1024
export const AUDIO_MAX_CLIP_MS = 20 * 60 * 1000
export const AUDIO_HEADER_BYTES = 12
export const AUDIO_WINDOW_BYTES = 1024 * 1024
const ESTIMATE_BYTES_PER_SECOND = 4000

const ascii = (bytes: Uint8Array, at: number, text: string): boolean => {
  if (at < 0 || at + text.length > bytes.length) return false
  for (let index = 0; index < text.length; index++) if (bytes[at + index] !== text.charCodeAt(index)) return false
  return true
}
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
const u32le = (bytes: Uint8Array, at: number) => view(bytes).getUint32(at, true)
const u32be = (bytes: Uint8Array, at: number) => view(bytes).getUint32(at, false)

function isMp3Frame(bytes: Uint8Array, at: number): boolean {
  return at + 4 <= bytes.length && bytes[at] === 0xff && (bytes[at + 1] & 0xe0) === 0xe0
    && ((bytes[at + 1] >> 3) & 3) !== 1 && ((bytes[at + 1] >> 1) & 3) === 1
    && (bytes[at + 2] >> 4) > 0 && (bytes[at + 2] >> 4) < 15 && ((bytes[at + 2] >> 2) & 3) !== 3
}

/** Whether the first bytes could start a supported audio container. */
export function maybeAudio(header: Uint8Array): boolean {
  return (ascii(header, 0, 'RIFF') && ascii(header, 8, 'WAVE')) || ascii(header, 0, 'ID3') || isMp3Frame(header, 0)
    || ascii(header, 0, 'OggS') || ascii(header, 4, 'ftyp')
    || (header.length >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3)
}

export function estimateAudioMs(size: number): number {
  return Math.min(AUDIO_MAX_CLIP_MS, Math.max(1000, Math.floor(size * 1000 / ESTIMATE_BYTES_PER_SECOND)))
}

export function formatAudioDuration(ms: number): string {
  // Whole seconds, as players show them.
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const pad = (value: number) => String(value).padStart(2, '0')
  return seconds >= 3600
    ? `${Math.floor(seconds / 3600)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`
    : `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`
}

export function formatAudioSize(bytes: number): string {
  const format = (value: number) => String(Math.round(value * 10) / 10)
  return bytes >= 1024 * 1024 ? `${format(bytes / (1024 * 1024))} MiB` : `${format(bytes / 1024)} KiB`
}

/** Why a clip can't be sent as audio, or undefined when it is within the per-clip limits. */
export function audioLimitProblem(size: number, durationMs: number | undefined): string | undefined {
  if (size > AUDIO_MAX_CLIP_BYTES) return `it is ${formatAudioSize(size)}, over the ${formatAudioSize(AUDIO_MAX_CLIP_BYTES)} audio input limit`
  if (durationMs !== undefined && durationMs > AUDIO_MAX_CLIP_MS) return `it is ${formatAudioDuration(durationMs)} long, over the 20-minute audio input limit`
  return undefined
}

function wav(head: Uint8Array, length: number): number | undefined {
  let pos = 12
  let byteRate = 0
  while (pos + 8 <= head.length) {
    const size = u32le(head, pos + 4)
    if (ascii(head, pos, 'fmt ') && pos + 20 <= head.length) byteRate = u32le(head, pos + 16)
    if (ascii(head, pos, 'data')) {
      const start = pos + 8
      const data = size === 0 || size === 0xffffffff || start + size > length ? length - start : size
      return byteRate > 0 ? Math.floor(data * 1000 / byteRate) : undefined
    }
    pos += 8 + size + (size & 1)
  }
  return undefined
}

const MPEG1_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const MPEG2_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]

function mp3(head: Uint8Array, tail: Uint8Array, length: number): AudioProbe | undefined {
  let at = 0
  const tagged = head.length >= 10 && ascii(head, 0, 'ID3')
  if (tagged) {
    at = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f)
    at += (head[5] & 0x10) !== 0 ? 20 : 10
    const limit = Math.min(head.length - 4, at + 64 * 1024)
    while (at <= limit && !isMp3Frame(head, at)) at++
    if (at > limit) return at >= head.length && length > head.length ? { mimeType: 'audio/mpeg' } : undefined
  }
  if (!isMp3Frame(head, at)) return undefined
  const version = (head[at + 1] >> 3) & 3
  const mpeg1 = version === 3
  const bitrate = (mpeg1 ? MPEG1_BITRATES : MPEG2_BITRATES)[head[at + 2] >> 4]
  const rates = version === 3 ? [44100, 48000, 32000] : version === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000]
  const rate = rates[(head[at + 2] >> 2) & 3]
  const samples = mpeg1 ? 1152 : 576
  const frameLength = Math.floor(samples / 8 * bitrate * 1000 / rate) + ((head[at + 2] >> 1) & 1)
  if (!tagged && at + frameLength + 4 <= head.length && !isMp3Frame(head, at + frameLength)) return undefined
  const mono = head[at + 3] >> 6 === 3
  const xing = at + (mpeg1 ? (mono ? 21 : 36) : (mono ? 13 : 21))
  if (xing + 12 <= head.length && (ascii(head, xing, 'Xing') || ascii(head, xing, 'Info')) && (u32be(head, xing + 4) & 1) !== 0) {
    return { mimeType: 'audio/mpeg', durationMs: Math.floor(u32be(head, xing + 8) * samples * 1000 / rate) }
  }
  const vbri = at + 36
  if (vbri + 18 <= head.length && ascii(head, vbri, 'VBRI')) {
    return { mimeType: 'audio/mpeg', durationMs: Math.floor(u32be(head, vbri + 14) * samples * 1000 / rate) }
  }
  // Without a frame count (streamed or piped VBR output), the first frame's bitrate says little
  // about the rest; count every frame. Windows that don't cover the file leave it unknown, and
  // the caller rereads the whole clip.
  return { mimeType: 'audio/mpeg', durationMs: head.length >= length ? mp3FrameMs(head, at) : undefined }
}

function mp3FrameMs(bytes: Uint8Array, at: number): number {
  let ms = 0
  for (;;) {
    // Joined files carry their own ID3v2 tags between frames.
    while (at + 10 <= bytes.length && ascii(bytes, at, 'ID3')) {
      at += ((bytes[at + 6] & 0x7f) << 21 | (bytes[at + 7] & 0x7f) << 14 | (bytes[at + 8] & 0x7f) << 7 | (bytes[at + 9] & 0x7f)) + ((bytes[at + 5] & 0x10) !== 0 ? 20 : 10)
    }
    if (!isMp3Frame(bytes, at)) break
    const version = (bytes[at + 1] >> 3) & 3
    const mpeg1 = version === 3
    const bitrate = (mpeg1 ? MPEG1_BITRATES : MPEG2_BITRATES)[bytes[at + 2] >> 4]
    const rates = version === 3 ? [44100, 48000, 32000] : version === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000]
    const rate = rates[(bytes[at + 2] >> 2) & 3]
    const samples = mpeg1 ? 1152 : 576
    ms += samples * 1000 / rate
    at += Math.floor(samples / 8 * bitrate * 1000 / rate) + ((bytes[at + 2] >> 1) & 1)
  }
  return Math.floor(ms)
}

function ogg(head: Uint8Array, tail: Uint8Array): AudioProbe | undefined {
  if (head.length < 28) return undefined
  const payload = 27 + head[26]
  if (payload + 19 > head.length) return undefined
  const serial = u32le(head, 14)
  let rate: number
  let skip = 0
  if (ascii(head, payload, 'OpusHead')) {
    rate = 48000
    skip = view(head).getUint16(payload + 10, true)
  } else if (head[payload] === 1 && ascii(head, payload + 1, 'vorbis')) {
    rate = u32le(head, payload + 12)
  } else return undefined
  if (rate <= 0) return { mimeType: 'audio/ogg' }
  for (let index = tail.length - 27; index >= 0; index--) {
    if (!ascii(tail, index, 'OggS') || tail[index + 4] !== 0 || u32le(tail, index + 14) !== serial) continue
    const granule = view(tail).getBigInt64(index + 6, true)
    if (granule < 0n) continue
    return { mimeType: 'audio/ogg', durationMs: Math.floor(Math.max(0, Number(granule) - skip) * 1000 / rate) }
  }
  return { mimeType: 'audio/ogg' }
}

const AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B '])

function boxSize(bytes: Uint8Array, at: number, available: number): { size: number; header: number } | undefined {
  let size = u32be(bytes, at)
  let header = 8
  if (size === 1) {
    if (at + 16 > bytes.length) return undefined
    size = Number(view(bytes).getBigUint64(at + 8, false))
    header = 16
  } else if (size === 0) size = available
  return size < header ? undefined : { size, header }
}

function scanMovie(box: Uint8Array, found: { duration?: number; video: boolean; audio: boolean }): void {
  let pos = 0
  while (pos + 8 <= box.length) {
    const entry = boxSize(box, pos, box.length - pos)
    if (!entry || pos + entry.size > box.length) return
    const content = box.subarray(pos + entry.header, pos + entry.size)
    if (ascii(box, pos + 4, 'mvhd') && content.length >= 20) {
      const v1 = content[0] === 1
      const scale = u32be(content, v1 ? 20 : 12)
      const duration = v1 ? (content.length >= 32 ? Number(view(content).getBigUint64(24, false)) : 0) : u32be(content, 16)
      if (scale > 0 && duration > 0 && duration !== 0xffffffff && Number.isSafeInteger(duration)) found.duration = Math.floor(duration * 1000 / scale)
    } else if (ascii(box, pos + 4, 'hdlr') && content.length >= 12) {
      found.video ||= ascii(content, 8, 'vide')
      found.audio ||= ascii(content, 8, 'soun')
    } else if (ascii(box, pos + 4, 'trak') || ascii(box, pos + 4, 'mdia')) scanMovie(content, found)
    pos += entry.size
  }
}

function mp4(head: Uint8Array, tail: Uint8Array, length: number): AudioProbe | undefined {
  const brand = String.fromCharCode(...head.subarray(8, 12))
  const tailStart = length - tail.length
  let pos = 0
  while (pos + 8 <= length) {
    const inHead = pos + 8 <= head.length
    if (!inHead && pos < tailStart) break
    let window = inHead ? head : tail
    let local = inHead ? pos : pos - tailStart
    const entry = boxSize(window, local, length - pos)
    if (!entry) break
    if (ascii(window, local + 4, 'moov')) {
      if (local + entry.size > window.length) {
        if (pos < tailStart || pos + entry.size > length) break
        window = tail
        local = pos - tailStart
      }
      const found: { duration?: number; video: boolean; audio: boolean } = { video: false, audio: false }
      scanMovie(window.subarray(local + entry.header, local + entry.size), found)
      return found.audio && !found.video ? { mimeType: 'audio/mp4', ...(found.duration === undefined ? {} : { durationMs: found.duration }) } : undefined
    }
    pos += entry.size
  }
  return AUDIO_BRANDS.has(brand) ? { mimeType: 'audio/mp4' } : undefined
}

function varInt(bytes: Uint8Array, at: number, keepMarker: boolean): { value: number; length: number } | undefined {
  if (at >= bytes.length || bytes[at] === 0) return undefined
  const length = Math.clz32(bytes[at]) - 23
  if (at + length > bytes.length) return undefined
  let value = keepMarker ? bytes[at] : bytes[at] & (0xff >> length)
  for (let index = 1; index < length; index++) value = value * 256 + bytes[at + index]
  if (!keepMarker && value === 2 ** (7 * length) - 1) value = -1
  return { value, length }
}

const unsigned = (bytes: Uint8Array) => bytes.reduce((value, item) => value * 256 + item, 0)

type Element = { id: number; content: number; size: number }
function* elements(bytes: Uint8Array, start: number, end: number): Generator<Element> {
  let pos = start
  while (pos < end) {
    const id = varInt(bytes, pos, true)
    const size = id && varInt(bytes, pos + id.length, false)
    if (!id || !size) return
    const content = pos + id.length + size.length
    yield { id: id.value, content, size: size.value }
    if (size.value < 0) return
    pos = content + size.value
  }
}

function webm(head: Uint8Array, tail: Uint8Array): AudioProbe | undefined {
  const headerSize = varInt(head, 4, false)
  if (!headerSize) return undefined
  const body = 4 + headerSize.length
  const end = Math.min(head.length, body + headerSize.value)
  let docType: string | undefined
  for (const element of elements(head, body, end)) {
    if (element.id === 0x4282) docType = String.fromCharCode(...head.subarray(element.content, element.content + element.size)).replace(/\0+$/, '')
  }
  if (docType !== 'webm') return undefined
  const segment = varInt(head, end, true)
  if (segment?.value !== 0x18538067) return undefined
  const segmentSize = varInt(head, end + segment.length, false)
  if (!segmentSize) return undefined
  let duration: number | undefined
  let scale = 1_000_000
  let video = false
  let audio = false
  let tracks = false
  for (const element of elements(head, end + segment.length + segmentSize.length, head.length)) {
    if (element.id === 0x1f43b675 || element.size < 0 || element.content + element.size > head.length) break
    if (element.id === 0x1549a966) {
      for (const child of elements(head, element.content, element.content + element.size)) {
        const value = head.subarray(child.content, child.content + child.size)
        if (child.id === 0x2ad7b1 && value.length > 0 && value.length <= 8) scale = unsigned(value)
        else if (child.id === 0x4489 && (value.length === 4 || value.length === 8)) duration = value.length === 4 ? view(value).getFloat32(0, false) : view(value).getFloat64(0, false)
      }
    } else if (element.id === 0x1654ae6b) {
      tracks = true
      for (const entry of elements(head, element.content, element.content + element.size)) {
        if (entry.id !== 0xae) continue
        for (const child of elements(head, entry.content, entry.content + entry.size)) {
          if (child.id !== 0x83) continue
          const kind = unsigned(head.subarray(child.content, child.content + child.size))
          video ||= kind === 1
          audio ||= kind === 2
        }
      }
    }
  }
  if (!tracks || !audio || video) return undefined
  const durationMs = duration !== undefined && duration > 0 ? Math.floor(duration * scale / 1_000_000) : webmLastCluster(tail, scale)
  return { mimeType: 'audio/webm', ...(durationMs === undefined ? {} : { durationMs }) }
}

// Recordings written live (browser MediaRecorder) carry no Duration: use the last cluster.
function webmLastCluster(tail: Uint8Array, scale: number): number | undefined {
  for (let start = tail.length - 4; start >= 0; start--) {
    if (tail[start] !== 0x1f || tail[start + 1] !== 0x43 || tail[start + 2] !== 0xb6 || tail[start + 3] !== 0x75) continue
    const size = varInt(tail, start + 4, false)
    if (!size) continue
    const content = start + 4 + size.length
    const end = size.value < 0 ? tail.length : Math.min(tail.length, content + size.value)
    let timecode: number | undefined
    let latest = 0
    for (const element of elements(tail, content, end)) {
      if (element.size < 0 || element.content + element.size > tail.length) break
      let block = tail.subarray(element.content, element.content + element.size)
      if (element.id === 0xe7) timecode = unsigned(block)
      else if (element.id === 0xa3 || element.id === 0xa0) {
        if (element.id === 0xa0) {
          const inner = [...elements(block, 0, block.length)].find(child => child.id === 0xa1 && child.size >= 0)
          block = inner ? block.subarray(inner.content, inner.content + inner.size) : new Uint8Array()
        }
        const track = varInt(block, 0, false)
        if (track && block.length >= track.length + 2) latest = Math.max(latest, view(block).getInt16(track.length, false))
      }
    }
    if (timecode !== undefined) return Math.floor((timecode + latest) * scale / 1_000_000)
  }
  return undefined
}

/**
 * Returns the canonical MIME type and container duration, or undefined when the bytes are not
 * a supported audio container (including video files). Pass the first and last bytes of the
 * file (up to AUDIO_WINDOW_BYTES each), or the whole file as both windows.
 */
export function inspectAudio(head: Uint8Array, tail: Uint8Array, length: number): AudioProbe | undefined {
  try {
    if (!maybeAudio(head)) return undefined
    if (ascii(head, 0, 'RIFF')) {
      const durationMs = wav(head, length)
      return { mimeType: 'audio/wav', ...(durationMs === undefined ? {} : { durationMs }) }
    }
    if (ascii(head, 0, 'OggS')) return ogg(head, tail)
    if (ascii(head, 4, 'ftyp')) return mp4(head, tail, length)
    if (head[0] === 0x1a) return webm(head, tail)
    return mp3(head, tail, length)
  } catch (error) {
    if (error instanceof RangeError) return undefined
    throw error
  }
}
