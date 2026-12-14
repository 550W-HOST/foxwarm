// Media for the file viewer's browser tests: a generated WAV tone, the committed WebM clip and a
// byte-range responder like the Main server's path download and Code's read route.
import { readFile } from 'node:fs/promises'

/** A 4-second 320×180 VP8 WebM (ffmpeg testsrc2 at 10 fps, a keyframe every second). */
export const clipWebm = () => readFile(new URL('./fixtures/clip.webm', import.meta.url))

// A mono 16-bit PCM WAV tone of `seconds`.
export function toneWav(seconds, rate = 8000) {
  const samples = seconds * rate
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples * 2, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40)
  for (let index = 0; index < samples; index++) wav.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * index / rate) * 8000), 44 + index * 2)
  return wav
}

// Answers a media request with byte ranges, as the Main server's path download and Code's read route do.
export function serveRange(request, response, bytes, type) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '')
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes' }
  if (!match || (match[1] === '' && match[2] === '')) {
    response.writeHead(200, { ...headers, 'Content-Length': bytes.length })
    return response.end(bytes)
  }
  const start = match[1] === '' ? Math.max(0, bytes.length - Number(match[2])) : Number(match[1])
  const end = match[1] !== '' && match[2] !== '' ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1
  if (start >= bytes.length) {
    response.writeHead(416, { ...headers, 'Content-Range': `bytes */${bytes.length}` })
    return response.end()
  }
  response.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${bytes.length}`, 'Content-Length': end - start + 1 })
  response.end(bytes.subarray(start, end + 1))
}
