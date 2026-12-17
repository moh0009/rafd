import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module served to the browser
import { oggCrc, opusSamples, webmToOgg } from "../public/webm-to-ogg.js";

const el = (id: number[], body: number[]) => [...id, 0x80 | body.length, ...body]; // 1-byte size, body < 127
const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const opusHead = [...new TextEncoder().encode("OpusHead"), 1, 1, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0];
const packet = (n: number) => [0xf8, ...Array.from({ length: 10 }, (_, i) => (n + i) & 0xff)]; // CELT 20 ms, 1 frame
const block = (n: number) => el([0xa3], [0x81, 0, n, 0x80, ...packet(n)]);

/** A WebM shaped like Chrome's live recordings: unknown-size Segment and Cluster. */
function fakeWebm(count: number) {
  const tracks = el([0x16, 0x54, 0xae, 0x6b], el([0xae], el([0x63, 0xa2], opusHead)));
  const blocks = Array.from({ length: count }, (_, i) => block(i)).flat();
  return new Uint8Array([...el([0x1a, 0x45, 0xdf, 0xa3], [0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]), 0x18, 0x53, 0x80, 0x67, ...UNKNOWN, ...tracks, 0x1f, 0x43, 0xb6, 0x75, ...UNKNOWN, ...blocks]);
}

function readPages(ogg: Uint8Array) {
  const pages: { flags: number; granule: bigint; packets: number[][] }[] = [];
  let pos = 0;
  while (pos < ogg.length) {
    const v = new DataView(ogg.buffer, ogg.byteOffset + pos);
    expect(String.fromCharCode(...ogg.slice(pos, pos + 4))).toBe("OggS");
    const nseg = ogg[pos + 26]!;
    const lacing = [...ogg.slice(pos + 27, pos + 27 + nseg)];
    const len = 27 + nseg + lacing.reduce((a, b) => a + b, 0);
    const copy = ogg.slice(pos, pos + len);
    copy.fill(0, 22, 26);
    expect(oggCrc(copy)).toBe(v.getUint32(22, true));
    const packets: number[][] = [];
    let o = pos + 27 + nseg;
    let cur: number[] = [];
    for (const l of lacing) {
      cur.push(...ogg.slice(o, o + l));
      o += l;
      if (l < 255) {
        packets.push(cur);
        cur = [];
      }
    }
    pages.push({ flags: ogg[pos + 5]!, granule: v.getBigUint64(6, true), packets });
    pos += len;
  }
  return pages;
}

describe("webm-to-ogg (voice recordings)", () => {
  it("uses Ogg's CRC-32 (check value of '123456789')", () => {
    expect(oggCrc(new TextEncoder().encode("123456789"))).toBe(0x89a1897f);
  });

  it("counts Opus samples from the TOC byte", () => {
    expect(opusSamples(new Uint8Array([0xf8]))).toBe(960); // CELT 20 ms
    expect(opusSamples(new Uint8Array([0x19]))).toBe(2880 * 2); // SILK 60 ms, 2 frames
  });

  it("copies every packet into valid Ogg pages with the right granule", () => {
    const pages = readPages(webmToOgg(fakeWebm(300)));
    expect(pages[0]!.flags).toBe(0x02);
    expect(pages[0]!.packets[0]).toEqual(opusHead);
    expect(String.fromCharCode(...pages[1]!.packets[0]!.slice(0, 8))).toBe("OpusTags");
    const audio = pages.slice(2).flatMap((p) => p.packets);
    expect(audio).toEqual(Array.from({ length: 300 }, (_, i) => packet(i)));
    expect(pages.at(-1)!.flags).toBe(0x04);
    expect(pages.at(-1)!.granule).toBe(300n * 960n);
    expect(pages.length).toBeGreaterThan(3); // 300 packets do not fit one page (255 segments)
  });

  it("rejects an empty recording", () => {
    expect(() => webmToOgg(fakeWebm(0))).toThrow("empty");
  });
});
