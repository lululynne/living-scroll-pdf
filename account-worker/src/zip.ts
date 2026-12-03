// Minimal streaming zip writer. Entries are STOREd (PNG, JPEG, and PDF are
// already compressed) and their CRC-32 and size are known before the body is
// read, so every header is written up front and no data descriptor is needed.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Incremental CRC-32. Start with crc32Update(0xffffffff, ...) and finish with crc32Final. */
export function crc32Update(state: number, chunk: Uint8Array): number {
  let c = state;
  for (let index = 0; index < chunk.length; index += 1) c = CRC_TABLE[(c ^ chunk[index]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

export function crc32Final(state: number): number {
  return (state ^ 0xffffffff) >>> 0;
}

export function crc32(bytes: Uint8Array): number {
  return crc32Final(crc32Update(0xffffffff, bytes));
}

export type ZipEntry = {
  name: string;
  size: number;
  crc32: number;
  modifiedAt: number;
  /** Returns the body, or null to skip the entry (for example a missing object). */
  open: () => Promise<ReadableStream<Uint8Array> | null>;
};

/** A small in-memory entry written after all others, for example a report of missing files. */
export type ZipTrailer = { name: string; bytes: Uint8Array; modifiedAt: number };

export const ZIP_MAX_BYTES = 0xffff_fffe;
export const ZIP_MAX_ENTRIES = 0xfffe;

const encoder = new TextEncoder();

function dosDateTime(seconds: number): { time: number; date: number } {
  const value = new Date(seconds * 1000);
  const year = Math.max(1980, value.getUTCFullYear());
  return {
    time: (value.getUTCHours() << 11) | (value.getUTCMinutes() << 5) | Math.floor(value.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((value.getUTCMonth() + 1) << 5) | value.getUTCDate(),
  };
}

function localHeader(name: Uint8Array, entry: ZipEntry): Uint8Array {
  const out = new Uint8Array(30 + name.length);
  const view = new DataView(out.buffer);
  const { time, date } = dosDateTime(entry.modifiedAt);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0x0800, true); // UTF-8 names
  view.setUint16(8, 0, true); // stored
  view.setUint16(10, time, true);
  view.setUint16(12, date, true);
  view.setUint32(14, entry.crc32 >>> 0, true);
  view.setUint32(18, entry.size, true);
  view.setUint32(22, entry.size, true);
  view.setUint16(26, name.length, true);
  view.setUint16(28, 0, true);
  out.set(name, 30);
  return out;
}

function centralHeader(name: Uint8Array, entry: ZipEntry, offset: number): Uint8Array {
  const out = new Uint8Array(46 + name.length);
  const view = new DataView(out.buffer);
  const { time, date } = dosDateTime(entry.modifiedAt);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0x0800, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, time, true);
  view.setUint16(14, date, true);
  view.setUint32(16, entry.crc32 >>> 0, true);
  view.setUint32(20, entry.size, true);
  view.setUint32(24, entry.size, true);
  view.setUint16(28, name.length, true);
  view.setUint32(42, offset, true);
  out.set(name, 46);
  return out;
}

function endOfCentralDirectory(count: number, size: number, offset: number): Uint8Array {
  const out = new Uint8Array(22);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, size, true);
  view.setUint32(16, offset, true);
  return out;
}

/** Makes entry names unique and safe for every unzip tool. */
export function uniqueZipNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((raw) => {
    const cleaned = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^\.+/, "_").slice(0, 180) || "file";
    const dot = cleaned.lastIndexOf(".");
    const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
    const ext = dot > 0 ? cleaned.slice(dot) : "";
    let candidate = cleaned;
    for (let n = 2; seen.has(candidate.toLowerCase()); n += 1) candidate = `${stem} (${n})${ext}`;
    seen.add(candidate.toLowerCase());
    return candidate;
  });
}

/** `trailer` runs once after every entry has been opened, so it can report entries that were skipped. */
export function zipStream(entries: ZipEntry[], trailer?: () => ZipTrailer | null): ReadableStream<Uint8Array> {
  const central: Uint8Array[] = [];
  let offset = 0;
  let index = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let remaining = 0;
  let finished = false;
  let trailerDone = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        if (reader) {
          const { done, value } = await reader.read();
          if (done) {
            reader = null;
            if (remaining !== 0) throw new Error("zip entry shorter than recorded size");
            continue;
          }
          if (!value || value.byteLength === 0) continue;
          remaining -= value.byteLength;
          if (remaining < 0) throw new Error("zip entry longer than recorded size");
          offset += value.byteLength;
          controller.enqueue(value);
          return;
        }
        if (index < entries.length) {
          const entry = entries[index++];
          const body = await entry.open();
          if (!body) continue;
          const name = encoder.encode(entry.name);
          const header = localHeader(name, entry);
          central.push(centralHeader(name, entry, offset));
          offset += header.length;
          reader = body.getReader();
          remaining = entry.size;
          controller.enqueue(header);
          return;
        }
        if (!trailerDone) {
          trailerDone = true;
          const extra = trailer?.() ?? null;
          if (extra) {
            const entry: ZipEntry = {
              name: extra.name, size: extra.bytes.length, crc32: crc32(extra.bytes), modifiedAt: extra.modifiedAt, open: async () => null,
            };
            const name = encoder.encode(entry.name);
            const header = localHeader(name, entry);
            central.push(centralHeader(name, entry, offset));
            offset += header.length + extra.bytes.length;
            controller.enqueue(header);
            controller.enqueue(extra.bytes);
            return;
          }
        }
        if (!finished) {
          finished = true;
          const size = central.reduce((total, part) => total + part.length, 0);
          for (const part of central) controller.enqueue(part);
          controller.enqueue(endOfCentralDirectory(central.length, size, offset));
        }
        controller.close();
        return;
      }
    },
    async cancel(reason) {
      if (reader) await reader.cancel(reason);
    },
  });
}
