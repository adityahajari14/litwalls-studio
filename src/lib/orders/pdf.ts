import "server-only";

import { open, type FileHandle } from "node:fs/promises";

import { SRGB_PROFILE } from "@/lib/orders/srgb-profile";

/**
 * A minimal PDF writer: one picture to a page, centred, nothing lost.
 *
 * Hand-rolled like the ZIP writer, and for one good reason besides: a PDF can
 * hold the compressed data of a PNG exactly as it is. So the pixels drawn are
 * the pixels printed, with no JPEG in between, and a page costs no more memory
 * than its picture. Pages are written to disk as they come.
 *
 * Colours stay RGB with the sRGB profile inside the file. A press's own print
 * server knows its ink and paper; turning the colours to CMYK here would only
 * be a guess at them, and would dull the bright ones first.
 */

const POINTS_PER_INCH = 72;

export type PdfPage = {
  /** 8-bit RGB PNG, not interlaced. */
  png: Buffer;
  /** The paper, in inches. */
  page: { width: number; height: number };
  /** How big the picture prints, in inches. It goes in the middle of the paper. */
  image: { width: number; height: number };
  /** Its entry in the PDF's page list. */
  title: string;
};

export type PdfWriter = {
  add: (page: PdfPage) => Promise<void>;
  /** Writes the end of the file and closes it. Returns its size in bytes. */
  finish: () => Promise<number>;
  /** Closes the file as it is, after something went wrong. */
  abandon: () => Promise<void>;
};

/** The parts of a PNG a PDF needs: its size, and its compressed pixels untouched. */
export function readPng(png: Buffer): { width: number; height: number; data: Buffer[] } {
  if (png.readUInt32BE(0) !== 0x89504e47 || png.toString("latin1", 12, 16) !== "IHDR") {
    throw new Error("Not a PNG.");
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const [depth, colour, , , interlace] = png.subarray(24, 29);
  if (depth !== 8 || colour !== 2 || interlace !== 0) {
    throw new Error("Only a plain 8-bit RGB PNG can go in a PDF as it is.");
  }

  const data: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  return { width, height, data };
}

/** Text as PDF wants it outside a page: UTF-16, so any title survives. */
function pdfText(text: string): string {
  return `<FEFF${Buffer.from(text, "utf16le").swap16().toString("hex").toUpperCase()}>`;
}

const number = (value: number) => String(Number(value.toFixed(4)));

export async function createPdf(path: string, title: string): Promise<PdfWriter> {
  const file: FileHandle = await open(path, "w");
  let offset = 0;
  /** Where each object starts; object 1 is at index 0. */
  const objects: number[] = [];
  const pages: { id: number; title: string }[] = [];

  const write = async (part: string | Buffer) => {
    const bytes = typeof part === "string" ? Buffer.from(part, "latin1") : part;
    await file.writeFile(bytes);
    offset += bytes.length;
  };
  const reserve = () => objects.push(-1);
  const object = async (id: number, dictionary: string, stream?: Buffer[]) => {
    objects[id - 1] = offset;
    if (!stream) return write(`${id} 0 obj\n${dictionary}\nendobj\n`);
    const length = stream.reduce((sum, part) => sum + part.length, 0);
    await write(`${id} 0 obj\n<< ${dictionary} /Length ${length} >>\nstream\n`);
    for (const part of stream) await write(part);
    await write("\nendstream\nendobj\n");
  };

  const catalog = reserve();
  const tree = reserve();
  const outlines = reserve();
  const info = reserve();
  const colour = reserve();

  // The second line tells mail and file programs that this is not plain text.
  await write("%PDF-1.7\n");
  await write(Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  await object(colour, "/N 3 /Alternate /DeviceRGB", [SRGB_PROFILE]);

  return {
    async add({ png, page, image, title: pageTitle }) {
      const { width, height, data } = readPng(png);
      const picture = reserve();
      const content = reserve();
      const id = reserve();

      await object(
        picture,
        `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /BitsPerComponent 8 ` +
          `/ColorSpace [/ICCBased ${colour} 0 R] /Filter /FlateDecode ` +
          `/DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns ${width} >>`,
        data,
      );

      const [pageW, pageH, w, h] = [page.width, page.height, image.width, image.height].map(
        (inches) => inches * POINTS_PER_INCH,
      );
      await object(content, "", [
        Buffer.from(
          `q ${number(w)} 0 0 ${number(h)} ${number((pageW - w) / 2)} ${number((pageH - h) / 2)} cm /Sheet Do Q`,
        ),
      ]);
      await object(
        id,
        `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${number(pageW)} ${number(pageH)}] ` +
          `/Resources << /XObject << /Sheet ${picture} 0 R >> >> /Contents ${content} 0 R >>`,
      );
      pages.push({ id, title: pageTitle });
    },

    async finish() {
      try {
        const marks = pages.map(() => reserve());
        for (const [i, page] of pages.entries()) {
          await object(
            marks[i],
            `<< /Title ${pdfText(page.title)} /Parent ${outlines} 0 R /Dest [${page.id} 0 R /Fit]` +
              `${i > 0 ? ` /Prev ${marks[i - 1]} 0 R` : ""}${i < marks.length - 1 ? ` /Next ${marks[i + 1]} 0 R` : ""} >>`,
          );
        }
        await object(
          outlines,
          `<< /Type /Outlines /First ${marks[0]} 0 R /Last ${marks.at(-1)} 0 R /Count ${marks.length} >>`,
        );
        await object(
          tree,
          `<< /Type /Pages /Kids [${pages.map((page) => `${page.id} 0 R`).join(" ")}] /Count ${pages.length} >>`,
        );
        // Opens with the page list showing, and asks to be printed at actual size.
        await object(
          catalog,
          `<< /Type /Catalog /Pages ${tree} 0 R /Outlines ${outlines} 0 R /PageMode /UseOutlines ` +
            `/ViewerPreferences << /PrintScaling /None /PickTrayByPDFSize true >> >>`,
        );
        await object(info, `<< /Title ${pdfText(title)} /Producer ${pdfText("Litwalls Studio")} >>`);

        const start = offset;
        await write(
          `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
            objects.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("") +
            `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\n` +
            `startxref\n${start}\n%%EOF\n`,
        );
        return offset;
      } finally {
        await file.close();
      }
    },

    abandon: () => file.close(),
  };
}
