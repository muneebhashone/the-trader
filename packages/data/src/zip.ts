/**
 * Minimal ZIP reader — central-directory walk with stored and deflate entries only.
 *
 * Exists so the SEC fails-to-deliver archives (which are ZIPs containing one pipe-delimited
 * text file) can be read without adding a dependency. Deliberately narrow: no ZIP64, no
 * encryption, no spanning. Anything unexpected throws rather than returning partial data.
 */
import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

export interface ZipEntry {
  name: string;
  data: Buffer;
}

export function readZip(buf: Buffer, limits: { maxEntries?: number; maxBytes?: number } = {}): ZipEntry[] {
  const maxEntries = limits.maxEntries ?? 64;
  const maxBytes = limits.maxBytes ?? 512 * 1024 * 1024;
  if (buf.length < 22) throw new Error('not a zip: too short');

  // End of central directory: scan backwards over the (optional) comment.
  let eocd = -1;
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip: end of central directory not found');

  const count = buf.readUInt16LE(eocd + 10);
  if (count > maxEntries) throw new Error(`zip has ${count} entries (limit ${maxEntries})`);
  let off = buf.readUInt32LE(eocd + 16);

  const out: ZipEntry[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length) throw new Error('truncated central directory');
    if (buf.readUInt32LE(off) !== CEN_SIG) throw new Error('bad central directory entry');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);

    if (localOff + 30 > buf.length) throw new Error('bad local header offset');
    if (buf.readUInt32LE(localOff) !== LOC_SIG) throw new Error('bad local header signature');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const end = start + compSize;
    if (end > buf.length) throw new Error(`entry ${name} runs past end of archive`);
    const raw = buf.subarray(start, end);

    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`unsupported compression method ${method} for ${name}`);

    total += data.length;
    if (total > maxBytes) throw new Error(`zip inflates past ${maxBytes} bytes`);
    out.push({ name, data });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** First entry whose name matches, or throws. */
export function zipTextEntry(buf: Buffer, match: RegExp = /\.txt$/i): { name: string; text: string } {
  const entries = readZip(buf);
  const hit = entries.find((e) => match.test(e.name));
  if (!hit) throw new Error(`no entry matching ${match} (had: ${entries.map((e) => e.name).join(', ')})`);
  return { name: hit.name, text: hit.data.toString('utf8') };
}
