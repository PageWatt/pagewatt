// A small zip writer for the packages people install by hand (browser extension, WordPress plugin). The same files
// always give the same bytes: entries keep the given order and a fixed date (1 Jan 2026).
import { crc32, deflateRawSync } from 'node:zlib';

export function zip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name), packed = deflateRawSync(f.data, { level: 9 });
    // Fields shared by the local and the central header: version, flags, deflate, date, checksum, sizes.
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0); h.writeUInt16LE(8, 4); h.writeUInt16LE(((2026 - 1980) << 9) | (1 << 5) | 1, 8);
    h.writeUInt32LE(crc32(f.data), 10); h.writeUInt32LE(packed.length, 14); h.writeUInt32LE(f.data.length, 18); h.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), h, name, packed]);
    const tail = Buffer.alloc(14); tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00'), h, tail, name]));
    parts.push(local); offset += local.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1'); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}
