// Archive ZIP minimale, faite dans la page : quelques textes compressés, lisibles partout.

export interface TextFile {
  name: string;
  text: string;
}

export async function zip(files: readonly TextFile[], now = new Date()): Promise<Blob> {
  const parts: Uint8Array[] = [];
  const index: Uint8Array[] = [];
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  let at = 0;
  for (const f of files) {
    const name = new TextEncoder().encode(f.name);
    const data = new TextEncoder().encode(f.text);
    const packed = await deflate(data);
    const body = packed ?? data;
    // Version 2.0, noms en UTF-8, 8 = compressé, 0 = tel quel.
    const common = [[20, 2], [0x0800, 2], [packed ? 8 : 0, 2], [time, 2], [date, 2], [crc32(data), 4], [body.length, 4], [data.length, 4], [name.length, 2], [0, 2]];
    const local = bytes([[0x04034b50, 4], ...common]);
    index.push(bytes([[0x02014b50, 4], [20, 2], ...common, [0, 2], [0, 2], [0, 2], [0, 4], [at, 4]]), name);
    parts.push(local, name, body);
    at += local.length + name.length + body.length;
  }
  const size = index.reduce((n, p) => n + p.length, 0);
  const end = bytes([[0x06054b50, 4], [0, 2], [0, 2], [files.length, 2], [files.length, 2], [size, 4], [at, 4], [0, 2]]);
  return new Blob([...parts, ...index, end] as BlobPart[], { type: "application/zip" });
}

/** null : ce navigateur ne sait pas compresser. */
async function deflate(data: Uint8Array): Promise<Uint8Array | null> {
  try {
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

/** Nombres en petit-boutiste : [valeur, octets]. */
function bytes(fields: number[][]): Uint8Array {
  const out: number[] = [];
  for (const [value, size] of fields as [number, number][]) for (let i = 0; i < size; i++) out.push((value >>> (8 * i)) & 255);
  return Uint8Array.from(out);
}

export function crc32(data: Uint8Array): number {
  let c = ~0;
  for (const b of data) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return ~c >>> 0;
}
