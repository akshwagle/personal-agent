// A small QR code encoder (byte mode, error correction level L, versions 1 to 10, up to 271 bytes). No dependencies.
// Used to show the pairing code and the install link. `qrMatrix(text)` returns rows of booleans; `qrSvg(text)` returns an SVG string.

const versions = [null,
  { total: 26, ec: 7, blocks: [[1, 19]], align: [] },
  { total: 44, ec: 10, blocks: [[1, 34]], align: [6, 18] },
  { total: 70, ec: 15, blocks: [[1, 55]], align: [6, 22] },
  { total: 100, ec: 20, blocks: [[1, 80]], align: [6, 26] },
  { total: 134, ec: 26, blocks: [[1, 108]], align: [6, 30] },
  { total: 172, ec: 18, blocks: [[2, 68]], align: [6, 34] },
  { total: 196, ec: 20, blocks: [[2, 78]], align: [6, 22, 38] },
  { total: 242, ec: 24, blocks: [[2, 97]], align: [6, 24, 42] },
  { total: 292, ec: 30, blocks: [[2, 116]], align: [6, 26, 46] },
  { total: 346, ec: 18, blocks: [[2, 68], [2, 69]], align: [6, 28, 50] },
];

const exp = new Uint8Array(512); const log = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i += 1) { exp[i] = x; log[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
for (let i = 255; i < 512; i += 1) exp[i] = exp[i - 255];
const mul = (a, b) => (a && b ? exp[log[a] + log[b]] : 0);

function reedSolomon(data, ecLength) {
  let generator = [1];
  for (let i = 0; i < ecLength; i += 1) {
    const next = new Array(generator.length + 1).fill(0);
    generator.forEach((coefficient, index) => { next[index] ^= coefficient; next[index + 1] ^= mul(coefficient, exp[i]); });
    generator = next;
  }
  const remainder = new Array(ecLength).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder.shift();
    remainder.push(0);
    if (factor) generator.slice(1).forEach((coefficient, index) => { remainder[index] ^= mul(coefficient, factor); });
  }
  return remainder;
}

function bch(value, generator, bits) {
  let result = value << bits;
  const top = (n) => 31 - Math.clz32(n);
  while (result && top(result) >= top(generator)) result ^= generator << (top(result) - top(generator));
  return (value << bits) | result;
}

export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  const capacity = v => { const info = versions[v]; return info.blocks.reduce((sum, [count, size]) => sum + count * size, 0); };
  while (version <= 10 && Math.floor((capacity(version) * 8 - 4 - (version < 10 ? 8 : 16)) / 8) < bytes.length) version += 1;
  if (version > 10) throw new RangeError("This text is too long for a QR code here.");
  const info = versions[version];
  const dataLength = capacity(version);

  const bits = [];
  const put = (value, count) => { for (let i = count - 1; i >= 0; i -= 1) bits.push((value >> i) & 1); };
  put(4, 4); put(bytes.length, version < 10 ? 8 : 16);
  bytes.forEach(byte => put(byte, 8));
  put(0, Math.min(4, dataLength * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) codewords.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0; codewords.length < dataLength; pad += 1) codewords.push(pad % 2 ? 0x11 : 0xec);

  const blocks = []; let offset = 0;
  for (const [count, size] of info.blocks) for (let i = 0; i < count; i += 1) { const data = codewords.slice(offset, offset + size); offset += size; blocks.push({ data, ec: reedSolomon(data, info.ec) }); }
  const interleaved = [];
  const longest = Math.max(...blocks.map(block => block.data.length));
  for (let i = 0; i < longest; i += 1) for (const block of blocks) if (i < block.data.length) interleaved.push(block.data[i]);
  for (let i = 0; i < info.ec; i += 1) for (const block of blocks) interleaved.push(block.ec[i]);

  const size = 17 + version * 4;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, value, lock = true) => { modules[r][c] = value; if (lock) reserved[r][c] = true; };

  const finder = (row, col) => {
    for (let r = -1; r <= 7; r += 1) for (let c = -1; c <= 7; c += 1) {
      const rr = row + r; const cc = col + c;
      if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
      const dark = r >= 0 && r <= 6 && c >= 0 && c <= 6 && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      set(rr, cc, dark);
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  for (let i = 8; i < size - 8; i += 1) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const positions = info.align;
  for (const r of positions) for (const c of positions) {
    const last = positions[positions.length - 1];
    if ((r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6)) continue;
    for (let dr = -2; dr <= 2; dr += 1) for (let dc = -2; dc <= 2; dc += 1) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
  }
  set(size - 8, 8, true);
  for (let i = 0; i < 9; i += 1) { if (i !== 6) { reserved[8][i] = true; reserved[i][8] = true; } }
  for (let i = 0; i < 8; i += 1) { reserved[8][size - 1 - i] = true; reserved[size - 1 - i][8] = true; }
  if (version >= 7) for (let i = 0; i < 6; i += 1) for (let j = 0; j < 3; j += 1) { reserved[i][size - 11 + j] = true; reserved[size - 11 + j][i] = true; }

  const dataBits = [];
  for (const byte of interleaved) put2(dataBits, byte, 8);
  function put2(target, value, count) { for (let i = count - 1; i >= 0; i -= 1) target.push((value >> i) & 1); }

  const masks = [
    (r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  function build(mask) {
    const grid = modules.map(row => row.slice());
    let index = 0; let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < size; step += 1) {
        const r = upward ? size - 1 - step : step;
        for (let c = right; c >= right - 1; c -= 1) {
          if (reserved[r][c]) continue;
          const bit = index < dataBits.length ? dataBits[index] === 1 : false;
          index += 1;
          grid[r][c] = bit !== masks[mask](r, c);
        }
      }
      upward = !upward;
    }
    const format = bch((1 << 3) | mask, 0x537, 10) ^ 0x5412;
    const bitAt = i => ((format >> i) & 1) === 1;
    for (let i = 0; i < 15; i += 1) {
      const value = bitAt(i);
      if (i < 6) grid[i][8] = value; else if (i < 8) grid[i + 1][8] = value; else grid[size - 15 + i][8] = value;
      if (i < 8) grid[8][size - 1 - i] = value; else if (i < 9) grid[8][15 - i] = value; else grid[8][15 - i - 1] = value;
    }
    grid[size - 8][8] = true;
    if (version >= 7) {
      const code = bch(version, 0x1f25, 12);
      for (let i = 0; i < 18; i += 1) { const value = ((code >> i) & 1) === 1; grid[Math.floor(i / 3)][size - 11 + (i % 3)] = value; grid[size - 11 + (i % 3)][Math.floor(i / 3)] = value; }
    }
    return grid;
  }

  function penalty(grid) {
    let score = 0;
    for (let pass = 0; pass < 2; pass += 1) for (let a = 0; a < size; a += 1) {
      let run = 1;
      for (let b = 1; b < size; b += 1) {
        const same = (pass ? grid[b][a] : grid[a][b]) === (pass ? grid[b - 1][a] : grid[a][b - 1]);
        if (same) { run += 1; if (run === 5) score += 3; else if (run > 5) score += 1; } else run = 1;
      }
    }
    for (let r = 0; r < size - 1; r += 1) for (let c = 0; c < size - 1; c += 1) if (grid[r][c] === grid[r + 1][c] && grid[r][c] === grid[r][c + 1] && grid[r][c] === grid[r + 1][c + 1]) score += 3;
    const dark = grid.flat().filter(Boolean).length;
    score += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
    return score;
  }

  let best = null;
  for (let mask = 0; mask < 8; mask += 1) { const grid = build(mask); const score = penalty(grid); if (!best || score < best.score) best = { grid, score }; }
  return best.grid;
}

export function qrSvg(text, { scale = 6, quiet = 4, label = "QR code" } = {}) {
  const grid = qrMatrix(text);
  const size = grid.length + quiet * 2;
  const rects = [];
  grid.forEach((row, r) => row.forEach((dark, c) => { if (dark) rects.push(`M${c + quiet} ${r + quiet}h1v1h-1z`); }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size * scale}" height="${size * scale}" role="img" aria-label="${label}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${rects.join("")}" fill="#000"/></svg>`;
}
