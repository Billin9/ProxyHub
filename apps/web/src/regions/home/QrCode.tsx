import { useMemo } from 'react';
import { encodeQr } from './qr.ts';

export interface QrCodeProps {
  text: string;
  label: string;
}

/** 把分享链接渲染为本地 SVG 二维码（不在页面显示原始凭据）。 */
export function QrCode({ text, label }: QrCodeProps) {
  const result = useMemo(() => {
    try {
      return { matrix: encodeQr(text), error: '' };
    } catch (caught) {
      return {
        matrix: null,
        error: caught instanceof Error ? caught.message : '无法生成二维码',
      };
    }
  }, [text]);

  if (!result.matrix) {
    return (
      <p className="field-error" role="alert">
        {result.error}
      </p>
    );
  }

  const { matrix } = result;
  const quiet = 4;
  const extent = matrix.size + quiet * 2;
  let path = '';
  for (let row = 0; row < matrix.size; row += 1) {
    for (let col = 0; col < matrix.size; col += 1) {
      if (matrix.modules[row]?.[col]) {
        path += `M${col + quiet} ${row + quiet}h1v1h-1z`;
      }
    }
  }

  return (
    <svg
      className="qr-code"
      viewBox={`0 0 ${extent} ${extent}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
      data-qr-version={matrix.version}
    >
      <rect width={extent} height={extent} fill="#fff" />
      <path d={path} fill="#162034" />
    </svg>
  );
}
