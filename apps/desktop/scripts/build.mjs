import { build } from 'esbuild';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
await build({
  absWorkingDir: root,
  entryPoints: { main: 'src/main/index.ts', preload: 'src/preload/index.ts' },
  outdir: 'dist',
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external: ['electron'],
});

const colors = {
  idle: [0x00, 0x7a, 0xff],
  core: [0x34, 0xc7, 0x59],
  proxy: [0xff, 0x3b, 0x30],
  tun: [0xaf, 0x52, 0xde],
};

function pngChunk(type, data) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  chunk.writeUInt32BE((~crc) >>> 0, chunk.length - 4);
  return chunk;
}

function prismSample(x, y) {
  const cx = Math.max(0, 7 - x, x - 25);
  const cy = Math.max(0, 7 - y, y - 25);
  if (cx ** 2 + cy ** 2 > 36) return 0;
  const distance = Math.abs(x - 16);
  const outer = y >= 6 && y <= 25 && distance <= (y - 5) * 0.54;
  const inner = y >= 13 && y <= 21 && distance <= (y - 12) * 0.54;
  return outer && !inner ? 2 : 1;
}

function badgeSample(x, y) {
  const distance = (x - 16) ** 2 + (y - 16) ** 2;
  if (distance > 14 ** 2) return 0;
  return distance > 10 ** 2 ? 2 : 1;
}

function renderIcon(size, background, sample = prismSample) {
  const stride = size * 4 + 1;
  const pixels = Buffer.alloc(size * stride);
  const samples = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let covered = 0;
      let white = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = (x + (sx + 0.5) / samples) * 32 / size;
          const py = (y + (sy + 0.5) / samples) * 32 / size;
          const color = sample(px, py);
          if (color > 0) covered++;
          if (color === 2) white++;
        }
      }
      if (!covered) continue;
      const offset = y * stride + 1 + x * 4;
      for (let channel = 0; channel < 3; channel++) {
        pixels[offset + channel] = Math.round(background[channel] + (255 - background[channel]) * white / covered);
      }
      pixels[offset + 3] = Math.round(covered * 255 / samples ** 2);
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderIco(color) {
  const sizes = [16, 32, 48, 256];
  const images = sizes.map((size) => renderIcon(size, color));
  const directory = Buffer.alloc(6 + sizes.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);
  let offset = directory.length;
  for (const [index, size] of sizes.entries()) {
    const entry = 6 + index * 16;
    directory[entry] = directory[entry + 1] = size % 256;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(images[index].length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += images[index].length;
  }
  return Buffer.concat([directory, ...images]);
}

const dist = new URL('../dist/', import.meta.url);
const icons = new URL('icons/', dist);
await mkdir(icons, { recursive: true });
await Promise.all(Object.entries(colors).flatMap(([state, color]) => [
  writeFile(new URL(`${state}.ico`, icons), renderIco(color)),
  writeFile(new URL(`icon-${state}.png`, dist), renderIcon(64, color)),
  ...(state === 'idle' ? [] : [
    writeFile(new URL(`badge-${state}.png`, dist), renderIcon(16, color, badgeSample)),
  ]),
]));
await copyFile(new URL('idle.ico', icons), new URL('icon.ico', dist));
