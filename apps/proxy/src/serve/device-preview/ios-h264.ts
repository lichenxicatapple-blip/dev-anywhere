import { DEVICE_PREVIEW_FRAME_MAX_BYTES } from "@dev-anywhere/shared";
import type { DevicePreviewH264Packet } from "./types.js";

const START = Buffer.from([0, 0, 1]);

// Read the SPS directly from the compressed stream. The simulator's physical
// orientation is not necessarily the orientation of the composited image.
function pictureSize(sps: Buffer) {
  if (sps.length > 4096) throw new Error("Invalid H.264 sequence parameters");
  const rbsp: number[] = [];
  for (let i = 1; i < sps.length; i++) {
    if (sps[i] === 3 && sps[i - 1] === 0 && sps[i - 2] === 0) continue;
    rbsp.push(sps[i]!);
  }
  let position = 24; // profile, constraints, level
  function bit() {
    if (position >= rbsp.length * 8) throw new Error("Truncated H.264 sequence parameters");
    const index = position++;
    return (rbsp[index >> 3]! >> (7 - (index & 7))) & 1;
  }
  function unsigned() {
    let size = 0;
    while (bit() === 0) {
      if (++size > 24) throw new Error("Invalid H.264 Exp-Golomb code");
    }
    let code = 1;
    while (size-- > 0) code = code * 2 + bit();
    return code - 1;
  }
  unsigned(); // seq_parameter_set_id
  let chroma = 1;
  if (![66, 77, 88].includes(rbsp[0]!)) {
    chroma = unsigned();
    const separate = chroma === 3 && bit();
    unsigned(); // bit_depth_luma_minus8
    unsigned(); // bit_depth_chroma_minus8
    bit();
    if (bit()) {
      for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) {
        if (!bit()) continue;
        let scale = 8;
        for (let j = 0; scale && j < (i < 6 ? 16 : 64); j++) {
          const code = unsigned();
          const delta = code & 1 ? (code + 1) / 2 : -code / 2;
          scale = (scale + delta) & 255;
        }
      }
    }
    if (separate) chroma = 0;
  }
  unsigned(); // log2_max_frame_num_minus4
  const order = unsigned();
  if (order === 0) unsigned();
  if (order === 1) {
    bit();
    unsigned();
    unsigned();
    const cycle = unsigned();
    for (let i = 0; i < cycle; i++) unsigned();
  }
  unsigned(); // max_num_ref_frames
  bit();
  let width = 16 * (1 + unsigned());
  let height = 16 * (1 + unsigned());
  const progressive = bit();
  if (!progressive) bit();
  height *= 2 - progressive;
  bit();
  if (bit()) {
    width -= (unsigned() + unsigned()) * (chroma === 1 || chroma === 2 ? 2 : 1);
    height -= (unsigned() + unsigned()) * (chroma === 1 ? 2 : 1) * (2 - progressive);
  }
  if (width < 1 || height < 1 || width > 16384 || height > 16384)
    throw new Error("Invalid H.264 picture size");
  return { width, height };
}

/** idb's Annex B writer sends one access unit per gRPC response, possibly
 * containing SEI and multiple slices. Never pass a partial picture to WebCodecs. */
export class IosH264Stream {
  private synchronized = false;

  constructor(private readonly onSize: (width: number, height: number) => void) {}

  parse(au: Buffer, fps: number): DevicePreviewH264Packet[] {
    if (au.length > DEVICE_PREVIEW_FRAME_MAX_BYTES) {
      // Once a picture is skipped its dependants must wait for the next closed GOP.
      this.synchronized = false;
      return [];
    }
    let offset = au.indexOf(START);
    if (offset < 0 || offset > 1 || (offset && au[0] !== 0))
      throw new Error("Invalid idb Annex B access unit");
    const config: Buffer[] = [];
    const slices: Buffer[] = [];
    let sps: Buffer | undefined;
    let pps = false;
    let keyframe = false;
    let picture = false;
    while (offset >= 0) {
      const header = offset + START.length;
      const start = offset > 0 && au[offset - 1] === 0 ? offset - 1 : offset;
      offset = au.indexOf(START, header);
      const end = offset < 0 ? au.length : offset > 0 && au[offset - 1] === 0 ? offset - 1 : offset;
      if (header >= end || config.length + slices.length > 1024)
        throw new Error("Malformed idb Annex B access unit");
      const type = au[header]! & 31;
      const nal = au.subarray(start, end);
      if (type === 7 || type === 8) {
        if (type === 7) sps = au.subarray(header, end);
        else pps = true;
        config.push(nal);
      } else {
        if (type === 5) keyframe = true;
        if (type === 1 || type === 5) picture = true;
        slices.push(nal);
      }
    }
    const packets: DevicePreviewH264Packet[] = [];
    if (config.length) {
      this.synchronized = false;
      if (!sps || !pps || !keyframe) return [];
      const { width, height } = pictureSize(sps);
      this.onSize(width, height);
      packets.push({
        format: "h264_annex_b",
        kind: "configuration",
        keyframe: false,
        durationMs: 0,
        data: Buffer.concat(config),
      });
      this.synchronized = true;
    }
    if (picture && this.synchronized) {
      packets.push({
        format: "h264_annex_b",
        kind: "frame",
        keyframe,
        durationMs: Math.round(1000 / fps),
        data: config.length ? Buffer.concat(slices) : au,
      });
    }
    return packets;
  }
}
