/**
 * The sRGB colour profile, as an ICC version 2 file.
 *
 * The image library's own is version 4, which not every print server reads.
 * Version 2 is understood by all of them, and is small enough to write out: the
 * three primaries, the white point and the tone curve from the sRGB standard.
 */

const CURVE_POINTS = 1024;

/** A number in ICC's 16.16 fixed point. */
function fixed(...values: number[]): Buffer {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => out.writeInt32BE(Math.round(value * 65536), i * 4));
  return out;
}

const tag = (type: string, body: Buffer) => Buffer.concat([Buffer.from(type, "latin1"), Buffer.alloc(4), body]);

function toneCurve(): Buffer {
  const out = Buffer.alloc(4 + CURVE_POINTS * 2);
  out.writeUInt32BE(CURVE_POINTS, 0);
  for (let i = 0; i < CURVE_POINTS; i += 1) {
    const v = i / (CURVE_POINTS - 1);
    const linear = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    out.writeUInt16BE(Math.round(linear * 65535), 4 + i * 2);
  }
  return tag("curv", out);
}

function description(text: string): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(text.length + 1);
  // After the plain text come an empty Unicode and an empty Macintosh name.
  return tag("desc", Buffer.concat([length, Buffer.from(`${text}\0`, "latin1"), Buffer.alloc(8 + 3 + 67)]));
}

function build(): Buffer {
  const curve = toneCurve();
  const tags: [string, Buffer][] = [
    ["desc", description("sRGB IEC61966-2.1")],
    ["cprt", tag("text", Buffer.from("Public domain\0", "latin1"))],
    ["wtpt", tag("XYZ ", fixed(0.9642, 1, 0.8249))],
    // The primaries, adapted to the D50 white that profiles are written against.
    ["rXYZ", tag("XYZ ", fixed(0.43607, 0.22249, 0.01392))],
    ["gXYZ", tag("XYZ ", fixed(0.38515, 0.71687, 0.09708))],
    ["bXYZ", tag("XYZ ", fixed(0.14307, 0.06061, 0.7141))],
    ["rTRC", curve],
    ["gTRC", curve],
    ["bTRC", curve],
  ];

  const table = Buffer.alloc(4 + tags.length * 12);
  table.writeUInt32BE(tags.length, 0);
  const body: Buffer[] = [];
  const placed = new Map<Buffer, number>();
  let at = 128 + table.length;
  tags.forEach(([name, data], i) => {
    if (!placed.has(data)) {
      const padded = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
      placed.set(data, at);
      body.push(padded);
      at += padded.length;
    }
    table.write(name, 4 + i * 12, "latin1");
    table.writeUInt32BE(placed.get(data)!, 8 + i * 12);
    table.writeUInt32BE(data.length, 12 + i * 12);
  });

  const header = Buffer.alloc(128);
  header.writeUInt32BE(at, 0);
  header.writeUInt32BE(0x02100000, 8); // version 2.1
  header.write("mntrRGB XYZ ", 12, "latin1");
  [2026, 1, 1, 0, 0, 0].forEach((part, i) => header.writeUInt16BE(part, 24 + i * 2));
  header.write("acsp", 36, "latin1");
  fixed(0.9642, 1, 0.8249).copy(header, 68);
  return Buffer.concat([header, table, ...body]);
}

export const SRGB_PROFILE = build();
