import * as fs from 'node:fs';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import os from 'node:os';

interface Cue {
  startMs: number;
  endMs: number;
  text: string;
}

const SAMPLE_RATE = 22050;
const BYTES_PER_SAMPLE = 2; // 16-bit PCM

const meetingCues: Cue[] = [
  { startMs: 0, endMs: 3000, text: "We planned to meet on Tuesday." },
  { startMs: 3000, endMs: 7000, text: "But the meeting has been moved to Thursday." },
  { startMs: 7000, endMs: 10000, text: "We'll meet in the library." },
  { startMs: 10000, endMs: 13000, text: "When will they meet?" },
  { startMs: 13000, endMs: 15000, text: "" }, // silence
  { startMs: 15000, endMs: 18000, text: "Where will they meet?" },
  { startMs: 18000, endMs: 20000, text: "" }, // silence
];

const convCues: Cue[] = [
  { startMs: 0, endMs: 2000, text: "Conversation One." },
  { startMs: 2000, endMs: 6000, text: "Tom, did we book the science hall for Friday morning?" },
  { startMs: 6000, endMs: 10000, text: "We reserved it first, but the Dean moved the workshop to Saturday in Room 302." },
  { startMs: 10000, endMs: 14000, text: "Good thing we checked. How many students signed up so far?" },
  { startMs: 14000, endMs: 18000, text: "Forty signed up online, though five canceled, so expect thirty five." },
  { startMs: 18000, endMs: 21000, text: "Question eight. Where will the workshop be held?" },
  { startMs: 21000, endMs: 22000, text: "" }, // silence
  { startMs: 22000, endMs: 25000, text: "Question nine. When will the workshop take place?" },
  { startMs: 25000, endMs: 26000, text: "" }, // silence
  { startMs: 26000, endMs: 29000, text: "Question ten. Who asked to change the schedule?" },
  { startMs: 29000, endMs: 29500, text: "" }, // silence
  { startMs: 29500, endMs: 31500, text: "Question eleven. How many students are expected?" },
  { startMs: 31500, endMs: 32000, text: "" }, // silence
];

function synthesizeCueToPcm(text: string, maxSamples: number): Int16Array {
  const targetSamples = Math.max(0, maxSamples);
  if (!text || text.trim() === '' || targetSamples === 0) {
    return new Int16Array(targetSamples);
  }

  const tmpId = Math.random().toString(36).substring(2);
  const tmpAiff = path.join(os.tmpdir(), `${tmpId}.aiff`);
  const tmpWav = path.join(os.tmpdir(), `${tmpId}.wav`);

  try {
    const escapedText = text.replace(/(["$`\\])/g, '\\$1');
    execSync(`say -r 210 -o "${tmpAiff}" "${escapedText}"`, { stdio: 'ignore' });
    execSync(`afconvert -f WAVE -d LEI16@22050 -c 1 "${tmpAiff}" "${tmpWav}"`, { stdio: 'ignore' });

    if (fs.existsSync(tmpWav)) {
      const wavBuffer = fs.readFileSync(tmpWav);
      const pcmData = parseWavDataChunk(wavBuffer);
      if (pcmData && pcmData.length > 0) {
        const int16 = new Int16Array(pcmData.buffer, pcmData.byteOffset, pcmData.byteLength / 2);
        const result = new Int16Array(targetSamples);
        const copyLen = Math.min(int16.length, targetSamples - 220);
        if (copyLen > 0) {
          result.set(int16.subarray(0, copyLen));
          const fadeSamples = Math.min(220, copyLen);
          const startFade = copyLen - fadeSamples;
          for (let i = 0; i < fadeSamples; i++) {
            const factor = (fadeSamples - i) / fadeSamples;
            result[startFade + i] = Math.round(result[startFade + i] * factor);
          }
        }
        return result;
      }
    }
  } catch (err) {
    console.warn(`[warn] say/afconvert failed for "${text}", generating fallback tone.`, err);
  } finally {
    try { if (fs.existsSync(tmpAiff)) fs.unlinkSync(tmpAiff); } catch {}
    try { if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav); } catch {}
  }

  const result = new Int16Array(targetSamples);
  const toneLen = Math.min(targetSamples, SAMPLE_RATE * 0.5);
  for (let i = 0; i < toneLen; i++) {
    const t = i / SAMPLE_RATE;
    const val = Math.sin(2 * Math.PI * 440 * t) * 10000;
    const env = i < 220 ? i / 220 : (toneLen - i) < 220 ? (toneLen - i) / 220 : 1;
    result[i] = Math.round(val * env);
  }
  return result;
}

function parseWavDataChunk(buffer: Buffer): Buffer | null {
  let offset = 12;
  while (offset < buffer.length - 8) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    if (chunkId === 'data') {
      return buffer.subarray(offset + 8, offset + 8 + chunkSize);
    }
    offset += 8 + chunkSize;
  }
  if (buffer.length > 44) {
    return buffer.subarray(44);
  }
  return null;
}

function generateWavFile(outputPath: string, totalDurationMs: number, cues: Cue[]) {
  const totalSamples = Math.floor((totalDurationMs / 1000) * SAMPLE_RATE);
  const masterPcm = new Int16Array(totalSamples);

  for (const cue of cues) {
    const startSample = Math.floor(cue.startMs * 22.05);
    const maxEndSample = Math.floor((cue.endMs - 40) * 22.05);
    const maxSamples = maxEndSample - startSample;

    if (maxSamples <= 0) continue;

    const cuePcm = synthesizeCueToPcm(cue.text, maxSamples);
    const writeLen = Math.min(cuePcm.length, maxSamples, totalSamples - startSample);
    if (writeLen > 0) {
      masterPcm.set(cuePcm.subarray(0, writeLen), startSample);
    }
  }

  const dataByteLength = masterPcm.byteLength;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataByteLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28);
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataByteLength, 40);

  const fileBuffer = Buffer.concat([header, Buffer.from(masterPcm.buffer, masterPcm.byteOffset, masterPcm.byteLength)]);
  fs.writeFileSync(outputPath, fileBuffer);
  console.log(`Successfully generated: ${outputPath} (${fileBuffer.length} bytes, duration: ${totalDurationMs}ms)`);
}

const outputDir = path.resolve(process.cwd(),'shared/demo/audio');
if (!fs.existsSync(outputDir)) {
  fs.mkdirSync(outputDir, { recursive: true });
}

generateWavFile(path.join(outputDir, 'meeting-20s.wav'), 20000, meetingCues);
generateWavFile(path.join(outputDir, 'conv-8-11-32s.wav'), 32000, convCues);
