export const PDF_TYPE = 'application/pdf';
export const DOWNLOAD_TYPE = 'application/octet-stream';
const TEXT_TYPE = 'text/plain; charset=utf-8';

const signatures: readonly { type: string; markers: readonly (readonly [string, number?])[] }[] = [
  { type: 'image/png', markers: [['\x89PNG\r\n\x1a\n']] },
  { type: 'image/jpeg', markers: [['\xff\xd8\xff']] },
  { type: 'image/gif', markers: [['GIF87a']] },
  { type: 'image/gif', markers: [['GIF89a']] },
  { type: 'image/webp', markers: [['RIFF'], ['WEBP', 8]] },
  { type: 'image/bmp', markers: [['BM'], ['\x00\x00\x00\x00', 6]] },
  { type: 'image/x-icon', markers: [['\x00\x00\x01\x00']] },
  { type: 'audio/wav', markers: [['RIFF'], ['WAVE', 8]] },
  { type: 'audio/flac', markers: [['fLaC']] },
];

const inlineTypes = new Set([
  PDF_TYPE, TEXT_TYPE, ...signatures.map(({ type }) => type),
  'image/avif', 'audio/mpeg', 'audio/mp4', 'video/mp4', 'audio/ogg', 'video/ogg', 'video/webm',
]);
const textExtension = /\.(?:txt|text|md|markdown|csv|tsv|json|log|yaml|yml)$/i;

function matches(bytes: Uint8Array, marker: string, offset = 0): boolean {
  for (let index = 0; index < marker.length; index++) {
    if (bytes[offset + index] !== marker.charCodeAt(index)) return false;
  }
  return true;
}

function isoMediaType(header: Uint8Array): string | undefined {
  if (header.length < 16 || !matches(header, 'ftyp', 4)) return;
  // Only inspect the bounded file-type box. Its minor version is not a brand.
  const size = new DataView(header.buffer, header.byteOffset, 4).getUint32(0);
  if (size < 16 || size > header.length || size % 4 !== 0) return;
  const major = String.fromCharCode(...header.subarray(8, 12));
  const brands = [major];
  for (let offset = 16; offset < size; offset += 4) {
    brands.push(String.fromCharCode(...header.subarray(offset, offset + 4)));
  }
  if (brands.includes('avif') || brands.includes('avis')) return 'image/avif';
  if (brands.includes('M4A ')) return 'audio/mp4';
  // Generic MP4 compatibility can also appear on image or other containers.
  if (/^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/.test(major)) return 'video/mp4';
}

function isMp3(bytes: Uint8Array): boolean {
  let offset = 0;
  if (bytes.length >= 10 && matches(bytes, 'ID3')) {
    const tagSize = bytes.subarray(6, 10);
    if (tagSize.some(byte => byte >= 128)) return false;
    offset = 10 + tagSize.reduce((size, byte) => size * 128 + byte, 0);
    if (bytes[3] === 4 && (bytes[5] & 0x10)) offset += 10;
  }
  if (offset + 4 > bytes.length || bytes[offset] !== 0xff) return false;
  const versionAndLayer = bytes[offset + 1];
  const rate = bytes[offset + 2];
  // MPEG frame sync, Layer III, and valid version, bit rate, and sample rate.
  return (versionAndLayer & 0xe6) === 0xe2 && (versionAndLayer & 0x18) !== 0x08 &&
    (rate & 0xf0) !== 0xf0 && (rate & 0x0c) !== 0x0c;
}

function isPlainText(bytes: Uint8Array): boolean {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  const chunkSize = 64 * 1024;
  let startOfText = true;
  try {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const end = offset + chunkSize;
      const text = decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.length });
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) return false;
      if (startOfText) {
        const start = text.trimStart();
        if (/^(?:<(?:[a-z/!?]|$)|#!)/i.test(start)) return false;
        startOfText = start.length === 0;
      }
    }
    return true;
  } catch { return false; }
}

export function detectContentType(bytes: Uint8Array, filename: string | null): string {
  const header = bytes.subarray(0, 4096);
  if (matches(header, '%PDF-')) {
    // Let the native viewer parse the document. Check the trailer without
    // decompressing or traversing any of the uploaded objects on the Worker.
    const trailer = new TextDecoder().decode(bytes.subarray(-4096));
    return /[\r\n]startxref\s+\d+\s+%%EOF(?:\s|$)/.test(trailer) ? PDF_TYPE : DOWNLOAD_TYPE;
  }
  for (const { type, markers } of signatures) {
    if (markers.every(([marker, offset]) => matches(header, marker, offset))) return type;
  }
  const isoType = isoMediaType(header);
  if (isoType) return isoType;
  if (matches(header, '\x1a\x45\xdf\xa3') && header.subarray(4, 256).some((byte, index) =>
    byte === 0x42 && matches(header, '\x82\x84webm', index + 5))) return 'video/webm';
  if (header.length >= 27 && matches(header, 'OggS\x00')) {
    const firstPacket = 27 + header[26];
    if (matches(header, '\x80theora', firstPacket)) return 'video/ogg';
    if (matches(header, 'OpusHead', firstPacket) || matches(header, '\x01vorbis', firstPacket)) return 'audio/ogg';
  }
  if (isMp3(bytes)) return 'audio/mpeg';
  if ((!filename?.includes('.') || textExtension.test(filename)) && isPlainText(bytes)) return TEXT_TYPE;
  return DOWNLOAD_TYPE;
}

export function deliveryContentType(storedType: string | null): string {
  const type = storedType ?? PDF_TYPE;
  return inlineTypes.has(type) ? type : DOWNLOAD_TYPE;
}
