import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'os';
import path from 'path';
import fs from 'fs-extra';
import { AUDIO_MAX_CLIP_BYTES, audioLimitProblem, formatAudioDuration, inspectAudio } from './audioClip';
import { readFileToolPath } from './fileToolCore';

const fixtures = path.join(__dirname, '..', 'src', 'audio-fixtures');

/** 8-bit mono PCM WAV at `rate` bytes per second; `declared` overrides the data chunk size. */
function wav(seconds: number, rate = 8000, declared?: number): Buffer {
  const samples = Math.floor(seconds * rate);
  const bytes = Buffer.alloc(44 + samples, 0x80);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(36 + samples, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate, 28); bytes.writeUInt16LE(1, 32); bytes.writeUInt16LE(8, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(declared ?? samples, 40);
  return bytes;
}

test('audio containers are recognized and durations read from their headers', async () => {
  const expected = [
    ['tone.mp3', 'audio/mpeg'], ['tone-cbr.mp3', 'audio/mpeg'], ['tone.ogg', 'audio/ogg'], ['tone-vorbis.ogg', 'audio/ogg'],
    ['tone.m4a', 'audio/mp4'], ['tone.webm', 'audio/webm'], ['tone-live.webm', 'audio/webm'],
  ] as const;
  for (const [name, mimeType] of expected) {
    const bytes = await fs.readFile(path.join(fixtures, name));
    const probe = inspectAudio(bytes, bytes, bytes.length);
    assert.equal(probe?.mimeType, mimeType, name);
    assert.ok(Math.abs((probe?.durationMs ?? 0) - 3000) <= 150, `${name}: ${probe?.durationMs}`);
  }
  for (const name of ['clip.mp4', 'clip.webm']) {
    const bytes = await fs.readFile(path.join(fixtures, name));
    assert.equal(inspectAudio(bytes, bytes, bytes.length), undefined, `${name} is video`);
  }
  assert.deepEqual(inspectAudio(wav(1.5), wav(1.5), wav(1.5).length), { mimeType: 'audio/wav', durationMs: 1500 });
  assert.equal(inspectAudio(Buffer.from('plain text that is long enough'), Buffer.alloc(0), 30), undefined);
  assert.equal(formatAudioDuration(3_903_000), '1:05:03');
  assert.equal(audioLimitProblem(AUDIO_MAX_CLIP_BYTES, 20 * 60 * 1000), undefined);
  assert.equal(audioLimitProblem(1000, 25 * 60 * 1000), 'it is 25:00 long, over the 20-minute audio input limit');
});

test('MP3 without a frame count is timed by counting its frames, also through read', async () => {
  // Piped LAME VBR output: no Xing header, and the first frames are silence at a low bitrate.
  const piped = await fs.readFile(path.join(fixtures, 'tone-piped-vbr.mp3'));
  const probe = inspectAudio(piped, piped, piped.length);
  assert.equal(probe?.mimeType, 'audio/mpeg');
  assert.ok(Math.abs((probe?.durationMs ?? 0) - 6000) <= 150, String(probe?.durationMs));
  // Windows that don't cover the file leave the duration to a full read.
  const minutes = Buffer.concat(Array(60).fill(piped));
  assert.equal(inspectAudio(minutes.subarray(0, 1024 * 1024), minutes.subarray(-1024 * 1024), minutes.length)?.durationMs, undefined);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-file-read-mp3-'));
  try {
    await fs.writeFile(path.join(root, 'six.mp3'), minutes);
    const six = await readFileToolPath(path.join(root, 'six.mp3'), 'six.mp3') as { output: string; inlineData?: unknown };
    assert.match(six.output, /^\[Audio loaded: six\.mp3, 6:0\d\]$/);
    assert.ok(six.inlineData);
    await fs.writeFile(path.join(root, 'long.mp3'), Buffer.concat(Array(210).fill(piped)));
    const long = await readFileToolPath(path.join(root, 'long.mp3'), 'long.mp3') as { output: string; inlineData?: unknown };
    assert.match(long.output, /^Audio file long\.mp3 \(audio\/mpeg, [\d.]+ MiB, 2[01]:\d\d\) was not loaded: it is 2[01]:\d\d long, over the 20-minute audio input limit/);
    assert.equal(long.inlineData, undefined);
  } finally {
    await fs.remove(root);
  }
});

test('read listens to an audio file and describes one over the per-clip limits', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'foxwarm-file-read-audio-'));
  try {
    const tone = wav(0.5);
    const tonePath = path.join(root, 'tone.wav');
    await fs.writeFile(tonePath, tone);
    assert.deepEqual(await readFileToolPath(tonePath, 'clips/tone.wav'), {
      output: '[Audio loaded: clips/tone.wav, 0:00]',
      mimeType: 'audio/wav',
      sizeBytes: tone.length,
      inlineData: { mimeType: 'audio/wav', data: tone.toString('base64'), name: 'tone.wav', path: 'clips/tone.wav' },
    });
    const longPath = path.join(root, 'long talk.wav');
    await fs.writeFile(longPath, wav(0, 8000, 40 * 1024 * 1024 - 44));
    await fs.truncate(longPath, 40 * 1024 * 1024);
    assert.deepEqual(await readFileToolPath(longPath, longPath), {
      output: `Audio file ${longPath} (audio/wav, 40 MiB, 1:27:22) was not loaded: it is 40 MiB, over the 37 MiB audio input limit. `
        + `Cut a shorter segment and read that instead, for example \`ffmpeg -ss 0 -t 600 -i '${longPath}' -c copy segment.wav\`.`,
    });
    // A video file stays a binary file.
    const videoPath = path.join(root, 'clip.mp4');
    await fs.copy(path.join(fixtures, 'clip.mp4'), videoPath);
    assert.equal(typeof await readFileToolPath(videoPath, videoPath), 'string');
  } finally {
    await fs.remove(root);
  }
});
