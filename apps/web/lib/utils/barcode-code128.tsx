'use client';

import React from 'react';

/**
 * Healthiva — Zero-Dependency Code 128 (Subset B) Barcode SVG Generator
 *
 * Designed for thermal label printing (100mm × 50mm, 75mm × 50mm) and patient chart labels.
 * Produces razor-sharp SVG vector output compatible with 203 DPI and 300 DPI thermal printers.
 * Encodes standard ASCII alphanumeric strings (e.g. UHID 'PT-000008', tokens 'T-001', invoices).
 */

// Code 128 standard pattern table: 107 symbols
// Each entry consists of 6 digits representing alternating widths of bars and spaces.
// Symbol 106 (STOP) has 7 digits (terminating with a 2-module bar).
const CODE128_PATTERNS: string[] = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213', // 0-9
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132', // 10-19
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211', // 20-29
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313', // 30-39
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331', // 40-49
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111', // 50-59
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214', // 60-69
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111', // 70-79
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141', // 80-89
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141', // 90-99
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112'                               // 100-106 (106 is STOP)
];

const START_CODE_B = 104;
const STOP_CODE = 106;

export interface Code128Options {
  height?: number;
  barWidth?: number;
  quietZone?: number;
  showText?: boolean;
  fontSize?: number;
  color?: string;
}

/**
 * Encodes an ASCII string into Code 128 (Subset B) modules.
 * Returns an array of alternating bar/space widths (in module units).
 */
export function encodeCode128B(text: string): { modules: number[]; totalModules: number } {
  const codes: number[] = [START_CODE_B];
  let checksum = START_CODE_B;

  for (let i = 0; i < text.length; i++) {
    const charCode = text.charCodeAt(i);
    // ASCII 32 (' ') to 126 ('~') mapped to Code 128 B values (0 to 94)
    const val = charCode >= 32 && charCode <= 126 ? charCode - 32 : 0;
    codes.push(val);
    checksum += val * (i + 1);
  }

  codes.push(checksum % 103);
  codes.push(STOP_CODE);

  const modules: number[] = [];
  let totalModules = 0;

  for (const code of codes) {
    const pattern = CODE128_PATTERNS[code];
    if (pattern) {
      for (let j = 0; j < pattern.length; j++) {
        const width = parseInt(pattern[j], 10);
        modules.push(width);
        totalModules += width;
      }
    }
  }

  return { modules, totalModules };
}

/**
 * Generates pure SVG markup for a Code 128 barcode.
 */
export function generateCode128Svg(text: string, options: Code128Options = {}): string {
  const height = options.height ?? 40;
  const barWidth = options.barWidth ?? 1.5;
  const quietZone = options.quietZone ?? 10;
  const showText = options.showText ?? true;
  const fontSize = options.fontSize ?? 11;
  const color = options.color ?? '#000000';

  const cleanText = text.trim();
  const { modules, totalModules } = encodeCode128B(cleanText);

  const totalWidth = totalModules * barWidth + quietZone * 2;
  const svgHeight = showText ? height + fontSize + 4 : height;

  let currentX = quietZone;
  let rects = '';

  for (let i = 0; i < modules.length; i++) {
    const width = modules[i] * barWidth;
    const isBar = i % 2 === 0;
    if (isBar) {
      rects += `<rect x="${currentX.toFixed(2)}" y="0" width="${width.toFixed(2)}" height="${height}" fill="${color}" />`;
    }
    currentX += width;
  }

  let textSvg = '';
  if (showText) {
    const textX = (totalWidth / 2).toFixed(2);
    const textY = height + fontSize;
    textSvg = `<text x="${textX}" y="${textY}" font-family="monospace, sans-serif" font-size="${fontSize}" font-weight="bold" text-anchor="middle" fill="${color}">${cleanText}</text>`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth.toFixed(2)} ${svgHeight}" width="${totalWidth.toFixed(2)}" height="${svgHeight}" shape-rendering="crispEdges">${rects}${textSvg}</svg>`;
}

/**
 * React Component for rendering Code 128 Barcode inline.
 */
export function Code128Barcode({
  text,
  height = 36,
  barWidth = 1.3,
  quietZone = 8,
  showText = true,
  fontSize = 10,
  color = '#000000',
  className = '',
}: Code128Options & { text: string; className?: string }) {
  const clean = text?.trim() || 'N/A';
  const { modules, totalModules } = encodeCode128B(clean);
  const totalWidth = totalModules * barWidth + quietZone * 2;
  const svgHeight = showText ? height + fontSize + 4 : height;

  let currentX = quietZone;
  const bars: { x: number; width: number }[] = [];

  for (let i = 0; i < modules.length; i++) {
    const width = modules[i] * barWidth;
    const isBar = i % 2 === 0;
    if (isBar) {
      bars.push({ x: currentX, width });
    }
    currentX += width;
  }

  const rectElements = bars.map((bar, idx) =>
    React.createElement('rect', {
      key: idx,
      x: bar.x.toFixed(2),
      y: 0,
      width: bar.width.toFixed(2),
      height: height,
      fill: color,
    })
  );

  const textElement = showText
    ? React.createElement(
        'text',
        {
          key: 'barcode-label',
          x: (totalWidth / 2).toFixed(2),
          y: height + fontSize,
          fontFamily: 'ui-monospace, monospace',
          fontSize: fontSize,
          fontWeight: 'bold',
          textAnchor: 'middle',
          fill: color,
          letterSpacing: '1px',
        },
        clean
      )
    : null;

  return React.createElement(
    'svg',
    {
      xmlns: 'http://www.w3.org/2000/svg',
      viewBox: `0 0 ${totalWidth.toFixed(2)} ${svgHeight}`,
      className: `inline-block ${className}`,
      style: { height: `${svgHeight}px`, width: 'auto', maxWidth: '100%' },
      shapeRendering: 'crispEdges',
      'aria-label': `Barcode ${clean}`,
    },
    ...rectElements,
    textElement
  );
}
