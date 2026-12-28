type Dimensions = { width: number; height: number };

function size(width: number, height: number): Dimensions | undefined {
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** Inspect the transferred bytes (which may be resized or transcoded), without decoding pixels. */
export function imageDimensions(data: Buffer, mime: string): Dimensions | undefined {
  if (
    mime === "image/png" &&
    data.length >= 24 &&
    data.readUInt32BE(0) === 0x89504e47 &&
    data.toString("ascii", 12, 16) === "IHDR"
  ) {
    return size(data.readUInt32BE(16), data.readUInt32BE(20));
  }
  if (mime === "image/gif" && data.length >= 10 && data.toString("ascii", 0, 3) === "GIF") {
    return size(data.readUInt16LE(6), data.readUInt16LE(8));
  }
  if (mime === "image/webp" && data.length >= 25 && data.toString("ascii", 8, 12) === "WEBP") {
    const chunk = data.toString("ascii", 12, 16);
    if (chunk === "VP8X" && data.length >= 30)
      return size(data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1);
    if (chunk === "VP8L" && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21);
      return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8 " && data.length >= 30) {
      return size(data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff);
    }
  }
  if (mime === "image/jpeg" && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2;
    while (offset + 3 < data.length && data[offset] === 0xff) {
      while (data[offset] === 0xff) offset++;
      if (offset + 2 >= data.length) break;
      const marker = data[offset++]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const length = data.readUInt16BE(offset);
      if (length < 2 || offset + length > data.length) break;
      if (length >= 7 && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return size(data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3));
      }
      offset += length;
    }
  }
  return undefined;
}
