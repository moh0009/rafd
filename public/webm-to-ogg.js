// Repackages a WebM/Opus recording (what Chrome's MediaRecorder makes) into Ogg/Opus, the
// format Telegram needs for a voice message. Opus packets are copied as-is: no re-encoding.

const ID = { SEGMENT: 0x18538067, CLUSTER: 0x1f43b675, TRACKS: 0x1654ae6b, TRACK_ENTRY: 0xae, BLOCK_GROUP: 0xa0, CODEC_PRIVATE: 0x63a2, SIMPLE_BLOCK: 0xa3, BLOCK: 0xa1 };
const MASTERS = new Set([ID.SEGMENT, ID.CLUSTER, ID.TRACKS, ID.TRACK_ENTRY, ID.BLOCK_GROUP]);

/** Reads an EBML variable-length integer. keepMarker = true for element IDs. */
function vint(b, pos, keepMarker) {
  const first = b[pos];
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8) throw new Error("Bad WebM data");
  let value = keepMarker ? first : first & (0xff >> len);
  let allOnes = value === (0xff >> len);
  for (let i = 1; i < len; i++) {
    value = value * 256 + b[pos + i];
    if (b[pos + i] !== 0xff) allOnes = false;
  }
  return { value, len, unknown: !keepMarker && allOnes };
}

/** Returns { head: OpusHead bytes or null, packets: Uint8Array[] } from WebM bytes. */
export function readWebmOpus(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let head = null;
  const packets = [];
  let pos = 0;
  while (pos < b.length) {
    const id = vint(b, pos, true);
    const size = vint(b, pos + id.len, false);
    const start = pos + id.len + size.len;
    // Masters are walked into, so unknown-size Segments and Clusters (live recordings) work.
    if (MASTERS.has(id.value)) {
      pos = start;
      continue;
    }
    const end = Math.min(start + size.value, b.length);
    if (id.value === ID.CODEC_PRIVATE) head = b.slice(start, end);
    else if (id.value === ID.SIMPLE_BLOCK || id.value === ID.BLOCK) {
      const track = vint(b, start, false);
      const flags = b[start + track.len + 2];
      if (flags & 0x06) throw new Error("Laced WebM blocks are not supported");
      packets.push(b.slice(start + track.len + 3, end));
    }
    pos = end;
  }
  return { head, packets };
}

/** Samples (at 48 kHz) in one Opus packet, from its TOC byte (RFC 6716 section 3.1). */
export function opusSamples(packet) {
  const toc = packet[0];
  const config = toc >> 3;
  const frameMs = config < 12 ? [10, 20, 40, 60][config % 4] : config < 16 ? [10, 20][config % 2] : [2.5, 5, 10, 20][config % 4];
  const c = toc & 3;
  const frames = c === 0 ? 1 : c === 3 ? (packet[1] ?? 0) & 0x3f : 2;
  return frameMs * 48 * frames;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();

/** Ogg's CRC-32: polynomial 0x04C11DB7, initial value 0, not reflected. */
export function oggCrc(bytes) {
  let crc = 0;
  for (const byte of bytes) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
  return crc;
}

function page(packets, granule, serial, seq, flags) {
  const lacing = [];
  for (const p of packets) {
    for (let n = p.length; ; n -= 255) {
      lacing.push(Math.min(n, 255));
      if (n < 255) break;
    }
  }
  const bodyLen = packets.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(27 + lacing.length + bodyLen);
  const v = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53, 0, flags]); // "OggS", version 0
  v.setBigUint64(6, BigInt(granule), true);
  v.setUint32(14, serial, true);
  v.setUint32(18, seq, true);
  out[26] = lacing.length;
  out.set(lacing, 27);
  let o = 27 + lacing.length;
  for (const p of packets) {
    out.set(p, o);
    o += p.length;
  }
  v.setUint32(22, oggCrc(out), true);
  return out;
}

const segs = (p) => Math.floor(p.length / 255) + 1;

/** Converts WebM/Opus bytes to an Ogg/Opus Uint8Array. */
export function webmToOgg(bytes) {
  const { head: codecHead, packets } = readWebmOpus(bytes);
  if (!packets.length) throw new Error("The recording is empty");
  const isHead = codecHead && String.fromCharCode(...codecHead.slice(0, 8)) === "OpusHead";
  const head = isHead ? codecHead : new Uint8Array([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 1, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0]);
  const vendor = new TextEncoder().encode("RAFD");
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  tags.set(new TextEncoder().encode("OpusTags"));
  new DataView(tags.buffer).setUint32(8, vendor.length, true);
  tags.set(vendor, 12);

  const serial = (Math.random() * 0xffffffff) >>> 0;
  const pages = [page([head], 0, serial, 0, 0x02), page([tags], 0, serial, 1, 0)];
  let granule = 0;
  let batch = [];
  let batchSegs = 0;
  packets.forEach((p, i) => {
    if (batchSegs + segs(p) > 255) {
      pages.push(page(batch, granule, serial, pages.length, 0));
      batch = [];
      batchSegs = 0;
    }
    batch.push(p);
    batchSegs += segs(p);
    granule += opusSamples(p);
    if (i === packets.length - 1) pages.push(page(batch, granule, serial, pages.length, 0x04));
  });
  const out = new Uint8Array(pages.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of pages) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
