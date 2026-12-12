# Audio container fixtures

Three-second 440 Hz sine tones (mono, 16 kHz) and two-second red video clips with a tone, made
with FFmpeg's `lavfi` sources. They exercise container recognition and duration parsing in
`audioClip.ts` and the .NET `AudioClip`; nothing decodes them.

| File | FFmpeg output options |
| --- | --- |
| `tone.mp3` | `-c:a libmp3lame -b:a 16k` (Xing/Info header) |
| `tone-cbr.mp3` | `-c:a libmp3lame -b:a 16k -write_xing 0 -id3v2_version 0` |
| `tone-piped-vbr.mp3` | 2 s `anullsrc` then 4 s `anoisesrc` (seed 7), `-c:a libmp3lame -q:a 3 -f mp3 pipe:1` (VBR without a frame count) |
| `tone.ogg` | `-c:a libopus -b:a 12k` |
| `tone-vorbis.ogg` | `-c:a libvorbis -q:a 0` |
| `tone.m4a` | `-c:a aac -b:a 16k` |
| `tone.webm` | `-c:a libopus -b:a 12k` |
| `tone-live.webm` | `-c:a libopus -b:a 12k -f webm -live 1 -cluster_time_limit 500` (no Duration element) |
| `clip.mp4` | `-c:v libx264 -c:a aac` (video: not audio input) |
| `clip.webm` | `-c:v libvpx -c:a libopus` (video: not audio input) |
