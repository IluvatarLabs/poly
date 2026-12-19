// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M, Versions 1–10).
// Supports payloads up to 213 UTF-8 bytes and renders a crisp high-contrast SVG with a 4-module quiet zone.

const SVG_NS = 'http://www.w3.org/2000/svg';

// Level M block specifications for Versions 1–10:
// [ecCodewordsPerBlock, group1Blocks, group1DataCodewords, group2Blocks, group2DataCodewords]
const LEVEL_M = [
  null,
  [10, 1, 16, 0, 0], // V1  (21×21): 16 data, 10 EC (max 14 UTF-8 bytes)
  [16, 1, 28, 0, 0], // V2  (25×25): 28 data, 16 EC (max 26 UTF-8 bytes)
  [26, 1, 44, 0, 0], // V3  (29×29): 44 data, 26 EC (max 42 UTF-8 bytes)
  [18, 2, 32, 0, 0], // V4  (33×33): 64 data, 36 EC (max 62 UTF-8 bytes)
  [24, 2, 43, 0, 0], // V5  (37×37): 86 data, 48 EC (max 84 UTF-8 bytes)
  [16, 4, 27, 0, 0], // V6  (41×41): 108 data, 64 EC (max 106 UTF-8 bytes)
  [18, 4, 31, 0, 0], // V7  (45×45): 124 data, 72 EC (max 122 UTF-8 bytes)
  [22, 2, 38, 2, 39], // V8  (49×49): 154 data, 88 EC (max 152 UTF-8 bytes)
  [22, 3, 36, 2, 37], // V9  (53×53): 182 data, 110 EC (max 180 UTF-8 bytes)
  [26, 4, 43, 1, 44], // V10 (57×57): 216 data, 130 EC (max 213 UTF-8 bytes)
];

// Alignment pattern center coordinates per version (ISO/IEC 18004 Annex E).
const ALIGNMENT_CENTERS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// GF(256) multiply with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
function gfMul(a, b) {
  let result = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i += 1) {
    if (y & 1) result ^= x;
    const hi = x & 0x80;
    x = (x << 1) & 0xff;
    if (hi) x ^= 0x1d;
    y >>= 1;
  }
  return result;
}

// Reed-Solomon generator polynomial of degree `degree` (leading x^degree term of 1 omitted).
function rsGenerator(degree) {
  const poly = new Uint8Array(degree);
  poly[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      poly[j] = gfMul(poly[j], root);
      if (j + 1 < degree) poly[j] ^= poly[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return poly;
}

function rsRemainder(data, generator) {
  const degree = generator.length;
  const rem = new Uint8Array(degree);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < degree - 1; j += 1) rem[j] = rem[j + 1];
    rem[degree - 1] = 0;
    for (let j = 0; j < degree; j += 1) rem[j] ^= gfMul(generator[j], factor);
  }
  return rem;
}

function pickVersion(byteLength) {
  for (let version = 1; version <= 10; version += 1) {
    const [, g1b, g1d, g2b, g2d] = LEVEL_M[version];
    const totalDataBytes = g1b * g1d + g2b * g2d;
    const countBits = version >= 10 ? 16 : 8;
    const maxBytes = Math.floor((totalDataBytes * 8 - 4 - countBits) / 8);
    if (byteLength <= maxBytes) return version;
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max 213).`);
}

function buildCodewords(bytes, version) {
  const [ecLen, g1b, g1d, g2b, g2d] = LEVEL_M[version];
  const totalDataBytes = g1b * g1d + g2b * g2d;
  const totalDataBits = totalDataBytes * 8;
  const countBits = version >= 10 ? 16 : 8;

  // Bit buffer: 4-bit Byte mode indicator (0100), character count, UTF-8 payload, terminator, padding.
  const bits = [];
  const pushBits = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, countBits);
  for (let i = 0; i < bytes.length; i += 1) pushBits(bytes[i], 8);
  const terminatorLen = Math.min(4, totalDataBits - bits.length);
  pushBits(0, terminatorLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(totalDataBytes);
  let byteIndex = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0;
    for (let j = 0; j < 8; j += 1) value = (value << 1) | bits[i + j];
    data[byteIndex++] = value;
  }
  const padBytes = [0xec, 0x11];
  let padTurn = 0;
  while (byteIndex < totalDataBytes) {
    data[byteIndex++] = padBytes[padTurn];
    padTurn ^= 1;
  }

  // Split into RS blocks and interleave data codewords followed by EC codewords.
  const generator = rsGenerator(ecLen);
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  const addGroup = (count, blockLen) => {
    for (let i = 0; i < count; i += 1) {
      const slice = data.subarray(offset, offset + blockLen);
      offset += blockLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsRemainder(slice, generator));
    }
  };
  addGroup(g1b, g1d);
  addGroup(g2b, g2d);

  const maxDataLen = Math.max(g1d, g2d);
  const totalCodewords = totalDataBytes + (g1b + g2b) * ecLen;
  const out = new Uint8Array(totalCodewords);
  let outIndex = 0;
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) out[outIndex++] = block[i];
    }
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const ec of ecBlocks) out[outIndex++] = ec[i];
  }
  return out;
}

function makeMatrix(size) {
  return Array.from({ length: size }, () => new Uint8Array(size));
}

function setFunctionPatterns(modules, isFunction, version) {
  const size = modules.length;
  const setFn = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunction[r][c] = 1;
  };

  // Timing patterns (row 6 and column 6).
  for (let i = 0; i < size; i += 1) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Three 7×7 finder patterns + 1-module white separators.
  const drawFinder = (centerRow, centerCol) => {
    for (let dr = -4; dr <= 4; dr += 1) {
      for (let dc = -4; dc <= 4; dc += 1) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        const dark = dist !== 2 && dist !== 4;
        setFn(centerRow + dr, centerCol + dc, dark);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(3, size - 4);
  drawFinder(size - 4, 3);

  // Alignment patterns (5×5, Versions 2–10).
  const centers = ALIGNMENT_CENTERS[version];
  for (const r of centers) {
    for (const c of centers) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8)) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(r + dr, c + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info cells and set mandatory dark module at (size - 8, 8).
  drawFormatBits(modules, isFunction, 0);
  setFn(size - 8, 8, true);

  // Version information (Versions 7–10, 18-bit Golay(18, 6)).
  if (version >= 7) {
    let rem = version << 12;
    for (let bit = 17; bit >= 12; bit -= 1) {
      if ((rem >>> bit) & 1) rem ^= 0x1f25 << (bit - 12);
    }
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = Boolean((bits >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(a, b, dark);
      setFn(b, a, dark);
    }
  }
}

// Format info for Level M (2-bit indicator `00`) + 3-bit mask index, BCH(15,5) masked with 0x5412.
function drawFormatBits(modules, isFunction, mask) {
  const size = modules.length;
  const data = (0b00 << 3) | (mask & 0x7);
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((rem >>> bit) & 1) rem ^= 0x537 << (bit - 10);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  const setBit = (r, c, bitIndex) => {
    modules[r][c] = (bits >>> bitIndex) & 1;
    if (isFunction) isFunction[r][c] = 1;
  };

  // First copy around top-left finder.
  for (let i = 0; i <= 5; i += 1) setBit(i, 8, i);
  setBit(7, 8, 6);
  setBit(8, 8, 7);
  setBit(8, 7, 8);
  for (let i = 9; i < 15; i += 1) setBit(8, 14 - i, i);

  // Second copy split across top-right and bottom-left finders.
  for (let i = 0; i < 8; i += 1) setBit(8, size - 1 - i, i);
  for (let i = 8; i < 15; i += 1) setBit(size - 15 + i, 8, i);
  modules[size - 8][8] = 1;
  if (isFunction) isFunction[size - 8][8] = 1;
}

function placeCodewords(modules, isFunction, codewords) {
  const size = modules.length;
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const col = right - dx;
        if (isFunction[row][col]) continue;
        let bit = 0;
        if (bitIndex < totalBits) {
          bit = (codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
          bitIndex += 1;
        }
        modules[row][col] = bit;
      }
    }
    upward = !upward;
  }
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMask(modules, isFunction, mask) {
  const size = modules.length;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!isFunction[r][c] && maskBit(mask, r, c)) modules[r][c] ^= 1;
    }
  }
}

// Standard ISO/IEC 18004 mask penalty scoring (N1=3, N2=3, N3=40, N4=10).
function penaltyScore(modules) {
  const size = modules.length;
  let score = 0;

  // Rule 1: adjacent modules in row/column with same color (>= 5 in a row).
  const scoreLine = getter => {
    let runColor = getter(0);
    let runLen = 1;
    for (let i = 1; i < size; i += 1) {
      const color = getter(i);
      if (color === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = color;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  };
  for (let i = 0; i < size; i += 1) {
    scoreLine(c => modules[i][c]);
    scoreLine(r => modules[r][i]);
  }

  // Rule 2: 2×2 blocks of same color.
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r][c];
      if (color === modules[r][c + 1] && color === modules[r + 1][c] && color === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns preceded or followed by 4 light modules.
  const matchPattern = (getter, start) => {
    const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    let m1 = true;
    let m2 = true;
    for (let k = 0; k < 11; k += 1) {
      const v = getter(start + k);
      if (v !== p1[k]) m1 = false;
      if (v !== p2[k]) m2 = false;
      if (!m1 && !m2) return 0;
    }
    return 40;
  };
  for (let i = 0; i < size; i += 1) {
    for (let j = 0; j <= size - 11; j += 1) {
      score += matchPattern(c => modules[i][c], j);
      score += matchPattern(r => modules[r][i], j);
    }
  }

  // Rule 4: balance of dark vs light modules.
  let dark = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) dark += modules[r][c];
  }
  const total = size * size;
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
  score += k * 10;

  return score;
}

/**
 * Encode a UTF-8 string into a QR matrix (`{ version, size, mask, modules }`).
 */
export function encodeQr(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const version = pickVersion(bytes.length);
  const size = 21 + 4 * (version - 1);
  const codewords = buildCodewords(bytes, version);

  const modules = makeMatrix(size);
  const isFunction = makeMatrix(size);
  setFunctionPatterns(modules, isFunction, version);
  placeCodewords(modules, isFunction, codewords);

  let bestMask = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    applyMask(modules, isFunction, mask);
    drawFormatBits(modules, null, mask);
    const score = penaltyScore(modules);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
    }
    applyMask(modules, isFunction, mask);
  }

  applyMask(modules, isFunction, bestMask);
  drawFormatBits(modules, null, bestMask);
  return { version, size, mask: bestMask, modules };
}

/**
 * Render a QR code SVG element with a 4-module white quiet zone and pure black modules.
 */
export function qrSvg(text) {
  const { size, modules } = encodeQr(text);
  const quiet = 4;
  const dim = size + quiet * 2;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${dim} ${dim}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Pairing QR code');
  svg.setAttribute('shape-rendering', 'crispEdges');

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(dim));
  bg.setAttribute('height', String(dim));
  bg.setAttribute('fill', '#ffffff');
  svg.append(bg);

  // Merge horizontal runs of dark modules per row for compact, crisp vector rendering.
  const segments = [];
  for (let r = 0; r < size; r += 1) {
    const row = modules[r];
    let c = 0;
    while (c < size) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < size && row[c]) c += 1;
      segments.push(`M${start + quiet} ${r + quiet}h${c - start}v1h-${c - start}z`);
    }
  }

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('fill', '#000000');
  path.setAttribute('d', segments.join(''));
  svg.append(path);
  return svg;
}
