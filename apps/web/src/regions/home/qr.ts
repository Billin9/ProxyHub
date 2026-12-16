/**
 * 轻量二维码编码器（字节模式，纠错等级 L，自动选择版本 1–15）。
 * 仅用于把 Shadowrocket 导入数据渲染为本地 SVG 二维码，不依赖外部服务或第三方库。
 */

export interface QrMatrix {
  version: number;
  size: number;
  /** 行优先的模块矩阵；true 表示深色。 */
  modules: boolean[][];
}

interface VersionSpec {
  version: number;
  ecPerBlock: number;
  blocks: number[];
  alignment: number[];
}

/** 纠错等级 L 的 RS 分块表与对齐图案中心坐标（版本 1–15）。 */
const VERSION_SPECS: VersionSpec[] = [
  { version: 1, ecPerBlock: 7, blocks: [19], alignment: [] },
  { version: 2, ecPerBlock: 10, blocks: [34], alignment: [6, 18] },
  { version: 3, ecPerBlock: 15, blocks: [55], alignment: [6, 22] },
  { version: 4, ecPerBlock: 20, blocks: [80], alignment: [6, 26] },
  { version: 5, ecPerBlock: 26, blocks: [108], alignment: [6, 30] },
  { version: 6, ecPerBlock: 18, blocks: [68, 68], alignment: [6, 34] },
  { version: 7, ecPerBlock: 20, blocks: [78, 78], alignment: [6, 22, 38] },
  { version: 8, ecPerBlock: 24, blocks: [97, 97], alignment: [6, 24, 42] },
  { version: 9, ecPerBlock: 30, blocks: [116, 116], alignment: [6, 26, 46] },
  { version: 10, ecPerBlock: 18, blocks: [68, 68, 69, 69], alignment: [6, 28, 50] },
  { version: 11, ecPerBlock: 20, blocks: [81, 81, 81, 81], alignment: [6, 30, 54] },
  { version: 12, ecPerBlock: 24, blocks: [92, 92, 93, 93], alignment: [6, 32, 58] },
  { version: 13, ecPerBlock: 26, blocks: [107, 107, 107, 107], alignment: [6, 34, 62] },
  { version: 14, ecPerBlock: 30, blocks: [115, 115, 115, 116], alignment: [6, 26, 46, 66] },
  { version: 15, ecPerBlock: 22, blocks: [87, 87, 87, 87, 87, 88], alignment: [6, 26, 48, 70] },
];

const ECC_FORMAT_L = 1;
const FIXED_MASK = 0;

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function reedSolomonDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < result.length; j += 1) {
      result[j] = gfMultiply(result[j]!, root);
      if (j + 1 < result.length) result[j] = result[j]! ^ result[j + 1]!;
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function reedSolomonRemainder(data: number[], divisor: number[]): number[] {
  const result = divisor.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ result.shift()!;
    result.push(0);
    for (let i = 0; i < divisor.length; i += 1) {
      result[i] = result[i]! ^ gfMultiply(divisor[i]!, factor);
    }
  }
  return result;
}

function formatBits(eccFormat: number, mask: number): number {
  const data = (eccFormat << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  }
  return (version << 12) | rem;
}

function utf8Bytes(text: string): number[] {
  if (typeof TextEncoder !== 'undefined') {
    return Array.from(new TextEncoder().encode(text));
  }
  const encoded = encodeURIComponent(text);
  const bytes: number[] = [];
  for (let index = 0; index < encoded.length; index += 1) {
    if (encoded[index] === '%') {
      bytes.push(Number.parseInt(encoded.slice(index + 1, index + 3), 16));
      index += 2;
    } else {
      bytes.push(encoded.charCodeAt(index));
    }
  }
  return bytes;
}

function chooseSpec(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const dataCodewords = spec.blocks.reduce((sum, value) => sum + value, 0);
    const countBits = spec.version <= 9 ? 8 : 16;
    const capacityBits = dataCodewords * 8;
    if (4 + countBits + byteLength * 8 <= capacityBits) return spec;
  }
  throw new Error('二维码内容过长，无法生成');
}

function buildCodewords(bytes: number[], spec: VersionSpec): number[] {
  const dataCodewords = spec.blocks.reduce((sum, value) => sum + value, 0);
  const capacityBits = dataCodewords * 8;
  const countBits = spec.version <= 9 ? 8 : 16;
  const bits: number[] = [];
  const appendBits = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  appendBits(0b0100, 4);
  appendBits(bytes.length, countBits);
  for (const byte of bytes) appendBits(byte, 8);
  for (let i = 0; i < 4 && bits.length < capacityBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const padded: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let value = 0;
    for (let j = 0; j < 8; j += 1) value = (value << 1) | bits[i + j]!;
    padded.push(value);
  }
  let padByte = 0xec;
  while (padded.length < dataCodewords) {
    padded.push(padByte);
    padByte = padByte === 0xec ? 0x11 : 0xec;
  }

  const dataBlocks: number[][] = [];
  const eccBlocks: number[][] = [];
  const divisor = reedSolomonDivisor(spec.ecPerBlock);
  let offset = 0;
  for (const blockLength of spec.blocks) {
    const block = padded.slice(offset, offset + blockLength);
    offset += blockLength;
    dataBlocks.push(block);
    eccBlocks.push(reedSolomonRemainder(block, divisor));
  }

  const codewords: number[] = [];
  const maxBlockLength = Math.max(...spec.blocks);
  for (let i = 0; i < maxBlockLength; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) codewords.push(block[i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of eccBlocks) {
      codewords.push(block[i]!);
    }
  }
  return codewords;
}

/** 把文本编码为二维码矩阵；内容超过版本 15 的容量时抛出错误。 */
export function encodeQr(text: string): QrMatrix {
  const bytes = utf8Bytes(text);
  if (bytes.length === 0) throw new Error('没有可生成二维码的内容');
  const spec = chooseSpec(bytes.length);
  const codewords = buildCodewords(bytes, spec);
  const version = spec.version;
  const size = version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    new Array<boolean>(size).fill(false),
  );

  const setFunction = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y]![x] = dark;
    isFunction[y]![x] = true;
  };

  const drawFinder = (left: number, top: number) => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const inside = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
        const distance = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        const dark = inside && (distance === 3 || distance <= 1);
        setFunction(left + dx, top + dy, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(size - 7, 0);
  drawFinder(0, size - 7);

  for (let i = 8; i < size - 8; i += 1) {
    setFunction(i, 6, i % 2 === 0);
    setFunction(6, i, i % 2 === 0);
  }

  const centers = spec.alignment;
  for (let rowIndex = 0; rowIndex < centers.length; rowIndex += 1) {
    for (let colIndex = 0; colIndex < centers.length; colIndex += 1) {
      if (
        (rowIndex === 0 && colIndex === 0) ||
        (rowIndex === 0 && colIndex === centers.length - 1) ||
        (rowIndex === centers.length - 1 && colIndex === 0)
      ) {
        continue;
      }
      const cx = centers[colIndex]!;
      const cy = centers[rowIndex]!;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // 格式信息固定使用纠错等级 L 与掩码 0。
  const format = formatBits(ECC_FORMAT_L, FIXED_MASK);
  const formatBit = (index: number) => ((format >>> index) & 1) !== 0;
  for (let i = 0; i <= 5; i += 1) setFunction(8, i, formatBit(i));
  setFunction(8, 7, formatBit(6));
  setFunction(8, 8, formatBit(7));
  setFunction(7, 8, formatBit(8));
  for (let i = 9; i < 15; i += 1) setFunction(14 - i, 8, formatBit(i));
  for (let i = 0; i < 8; i += 1) setFunction(size - 1 - i, 8, formatBit(i));
  for (let i = 8; i < 15; i += 1) setFunction(8, size - 15 + i, formatBit(i));
  setFunction(8, size - 8, true);

  if (version >= 7) {
    const vbits = versionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((vbits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(a, b, dark);
      setFunction(b, a, dark);
    }
  }

  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (isFunction[y]![x]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          const codeword = codewords[bitIndex >>> 3]!;
          dark = ((codeword >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex += 1;
        }
        if ((x + y) % 2 === 0) dark = !dark;
        modules[y]![x] = dark;
      }
    }
  }

  return { version, size, modules };
}
