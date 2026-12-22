// Pairing QR code SVG renderer backed by Project Nayuki's ISO/IEC 18004 QR Code generator (`qrcodegen.js`).
// Supports Versions 1–40 (Error Correction Level M) and builds a CSP-safe SVG with a 4-module quiet zone.
import qrcodegen from './qrcodegen.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Render a QR code SVG element with a 4-module white quiet zone and pure black modules.
 */
export function qrSvg(text) {
  const qr = qrcodegen.QrCode.encodeText(String(text ?? ''), qrcodegen.QrCode.Ecc.MEDIUM);
  const size = qr.size;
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
  for (let y = 0; y < size; y += 1) {
    let x = 0;
    while (x < size) {
      if (!qr.getModule(x, y)) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < size && qr.getModule(x, y)) x += 1;
      segments.push(`M${start + quiet} ${y + quiet}h${x - start}v1h-${x - start}z`);
    }
  }

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('fill', '#000000');
  path.setAttribute('d', segments.join(''));
  svg.append(path);
  return svg;
}
