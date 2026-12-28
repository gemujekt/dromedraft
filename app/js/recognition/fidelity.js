// Local, reference-agnostic visual fidelity measurement.
//
// The comparison deliberately operates on normalized raster data instead of
// recognition objects. It therefore measures what a user can actually see and
// remains independent of a particular diagram vocabulary or fixture set.

const DEFAULTS = Object.freeze({
  maxDimension: 420,
  minDimension: 72,
  boundaryToleranceRatio: 0.006,
  foregroundThreshold: null,
  backgroundPatchRatio: 0.045,
  occupancyGridSizes: Object.freeze([6, 12, 24]),
});

function clamp(value, low = 0, high = 1) {
  return Math.max(low, Math.min(high, Number(value) || 0));
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}

function sourceSize(source) {
  const width = Number(source?.videoWidth || source?.naturalWidth || source?.width);
  const height = Number(source?.videoHeight || source?.naturalHeight || source?.height);
  if (!(width > 0) || !(height > 0)) {
    throw new TypeError('Visual fidelity needs two canvas or image sources that are not empty.');
  }
  return { width, height };
}

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw new Error('Visual fidelity needs Canvas or OffscreenCanvas.');
}

function normalizedImageData(source, width, height) {
  const canvas = makeCanvas(width, height);
  const context = canvas.getContext('2d', { alpha: true, willReadFrequently: true });
  if (!context) throw new Error('2D canvas not available for visual fidelity.');
  context.clearRect(0, 0, width, height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  if (typeof ImageData !== 'undefined' && source instanceof ImageData) {
    const staging = makeCanvas(source.width, source.height);
    const stagingContext = staging.getContext('2d', { alpha: true });
    stagingContext.putImageData(source, 0, 0);
    context.drawImage(staging, 0, 0, width, height);
  } else {
    context.drawImage(source, 0, 0, width, height);
  }
  try {
    return context.getImageData(0, 0, width, height);
  } catch (error) {
    throw new Error(`Visual fidelity cannot read the pixels locally: ${error.message}`);
  }
}

function median(values) {
  if (!values.length) return 0;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function colorDistance(data, offset, color) {
  const alpha = data[offset + 3] / 255;
  const backgroundAlpha = color[3] / 255;
  const dr = (data[offset] - color[0]) / 255;
  const dg = (data[offset + 1] - color[1]) / 255;
  const db = (data[offset + 2] - color[2]) / 255;
  const da = alpha - backgroundAlpha;
  return Math.sqrt((dr * dr + dg * dg + db * db) / 3 + da * da * 0.45);
}

function estimateBackground(image, patchRatio) {
  const { data, width, height } = image;
  const patchW = Math.max(2, Math.round(width * patchRatio));
  const patchH = Math.max(2, Math.round(height * patchRatio));
  const samples = [];
  const origins = [
    [0, 0], [width - patchW, 0],
    [0, height - patchH], [width - patchW, height - patchH],
  ];
  for (const [originX, originY] of origins) {
    for (let y = originY; y < originY + patchH; y += 1) {
      for (let x = originX; x < originX + patchW; x += 1) {
        const offset = (y * width + x) * 4;
        samples.push([data[offset], data[offset + 1], data[offset + 2], data[offset + 3]]);
      }
    }
  }
  const color = [0, 1, 2, 3].map(channel => median(samples.map(sample => sample[channel])));
  const residuals = samples.map(sample => {
    const pseudo = new Uint8ClampedArray(sample);
    return colorDistance(pseudo, 0, color);
  });
  const residualMedian = median([...residuals]);
  const mad = median(residuals.map(value => Math.abs(value - residualMedian)));
  const noise = clamp(residualMedian + mad * 3.2, 0, 0.2);
  return { color, noise };
}

function foregroundMask(image, background, explicitThreshold) {
  const { data, width, height } = image;
  const threshold = explicitThreshold == null
    ? clamp(0.032 + background.noise * 2.8, 0.032, 0.18)
    : clamp(explicitThreshold, 0.005, 0.5);
  const mask = new Uint8Array(width * height);
  let count = 0;
  for (let index = 0; index < mask.length; index += 1) {
    const offset = index * 4;
    const distance = colorDistance(data, offset, background.color);
    if (distance > threshold) {
      mask[index] = 1;
      count += 1;
    }
  }
  return { mask, count, threshold };
}

function dilate(mask, width, height, radius) {
  if (radius <= 0) return mask.slice();
  const horizontal = new Uint8Array(mask.length);
  const output = new Uint8Array(mask.length);
  for (let y = 0; y < height; y += 1) {
    let active = 0;
    for (let x = -radius; x < width + radius; x += 1) {
      const entering = x + radius;
      const leaving = x - radius - 1;
      if (entering < width && mask[y * width + entering]) active += 1;
      if (leaving >= 0 && mask[y * width + leaving]) active -= 1;
      if (x >= 0 && x < width && active > 0) horizontal[y * width + x] = 1;
    }
  }
  for (let x = 0; x < width; x += 1) {
    let active = 0;
    for (let y = -radius; y < height + radius; y += 1) {
      const entering = y + radius;
      const leaving = y - radius - 1;
      if (entering < height && horizontal[entering * width + x]) active += 1;
      if (leaving >= 0 && horizontal[leaving * width + x]) active -= 1;
      if (y >= 0 && y < height && active > 0) output[y * width + x] = 1;
    }
  }
  return output;
}

function boundaryMask(mask, width, height) {
  const boundary = new Uint8Array(mask.length);
  let count = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (!mask[index]) continue;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1
          || !mask[index - 1] || !mask[index + 1]
          || !mask[index - width] || !mask[index + width]) {
        boundary[index] = 1;
        count += 1;
      }
    }
  }
  return { mask: boundary, count };
}

function matchedCount(mask, dilatedOther) {
  let matches = 0;
  for (let index = 0; index < mask.length; index += 1) {
    if (mask[index] && dilatedOther[index]) matches += 1;
  }
  return matches;
}

function symmetricF1(maskA, countA, maskB, countB, width, height, radius) {
  if (!countA && !countB) return 1;
  if (!countA || !countB) return 0;
  const dilatedA = dilate(maskA, width, height, radius);
  const dilatedB = dilate(maskB, width, height, radius);
  const recall = matchedCount(maskA, dilatedB) / countA;
  const precision = matchedCount(maskB, dilatedA) / countB;
  return precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
}

function rawMaskIou(maskA, maskB) {
  let intersection = 0;
  let union = 0;
  for (let index = 0; index < maskA.length; index += 1) {
    if (maskA[index] || maskB[index]) union += 1;
    if (maskA[index] && maskB[index]) intersection += 1;
  }
  return union ? intersection / union : 1;
}

function occupancyAt(mask, width, height, divisions) {
  const cells = new Float64Array(divisions * divisions);
  const areas = new Uint32Array(divisions * divisions);
  for (let y = 0; y < height; y += 1) {
    const cellY = Math.min(divisions - 1, Math.floor(y * divisions / height));
    for (let x = 0; x < width; x += 1) {
      const cellX = Math.min(divisions - 1, Math.floor(x * divisions / width));
      const cell = cellY * divisions + cellX;
      areas[cell] += 1;
      cells[cell] += mask[y * width + x];
    }
  }
  for (let cell = 0; cell < cells.length; cell += 1) cells[cell] /= areas[cell] || 1;
  return cells;
}

function occupancySimilarity(maskA, maskB, width, height, gridSizes) {
  const scales = [];
  for (const divisions of gridSizes) {
    const a = occupancyAt(maskA, width, height, divisions);
    const b = occupancyAt(maskB, width, height, divisions);
    let shared = 0;
    let total = 0;
    for (let index = 0; index < a.length; index += 1) {
      shared += Math.min(a[index], b[index]);
      total += Math.max(a[index], b[index]);
    }
    scales.push(total ? shared / total : 1);
  }
  // Fine grids carry more positional information; the geometric aggregation
  // prevents an excellent coarse grid from hiding a poor fine-grid result.
  const weights = scales.map((_, index) => index + 1);
  const weightTotal = weights.reduce((sum, value) => sum + value, 0);
  const similarity = Math.exp(scales.reduce((sum, value, index) =>
    sum + weights[index] * Math.log(Math.max(0.0001, value)), 0) / weightTotal);
  return { similarity, scales };
}

function rgbaSimilarity(a, offsetA, b, offsetB) {
  const dr = (a[offsetA] - b[offsetB]) / 255;
  const dg = (a[offsetA + 1] - b[offsetB + 1]) / 255;
  const db = (a[offsetA + 2] - b[offsetB + 2]) / 255;
  const da = (a[offsetA + 3] - b[offsetB + 3]) / 255;
  return clamp(1 - Math.sqrt((dr * dr + dg * dg + db * db) / 3 + da * da * 0.35));
}

function arrayColorSimilarity(a, b) {
  const da = a.map((value, index) => (value - b[index]) / 255);
  return clamp(1 - Math.sqrt((da[0] ** 2 + da[1] ** 2 + da[2] ** 2) / 3 + da[3] ** 2 * 0.35));
}

function colorSimilarity(imageA, imageB, maskA, maskB, backgroundA, backgroundB) {
  let shared = 0;
  let sum = 0;
  for (let index = 0; index < maskA.length; index += 1) {
    if (!maskA[index] || !maskB[index]) continue;
    sum += rgbaSimilarity(imageA.data, index * 4, imageB.data, index * 4);
    shared += 1;
  }
  const foreground = shared ? sum / shared : (maskA.some(Boolean) || maskB.some(Boolean) ? 0 : 1);
  const background = arrayColorSimilarity(backgroundA.color, backgroundB.color);
  // Background is visible too, but foreground appearance remains the primary
  // signal. The bottleneck cap also catches a completely wrong background.
  const weighted = foreground * 0.92 + background * 0.08;
  const bottleneckCap = 0.35 + Math.min(foreground, background) * 0.65;
  return { similarity: Math.min(weighted, bottleneckCap), foreground, background, shared };
}

function conservativeAggregate(dimensions) {
  const entries = [
    [dimensions.maskIou, 0.30],
    [dimensions.boundaryF1, 0.27],
    [dimensions.occupancyGrid, 0.23],
    [dimensions.colorSimilarity, 0.15],
    [dimensions.aspectRatio, 0.05],
  ];
  const geometric = Math.exp(entries.reduce((sum, [value, weight]) =>
    sum + weight * Math.log(Math.max(0.0001, value)), 0));
  const bottleneck = Math.min(...entries.map(([value]) => value));
  // A bottleneck cap and penalty make the result intentionally conservative:
  // no weighted high score may compensate for a missing contour or wrong hue.
  const bottleneckCap = 0.25 + bottleneck * 0.75;
  return Math.min(geometric, bottleneckCap) * (0.8 + bottleneck * 0.2);
}

/**
 * Compares two CanvasImageSources using only local browser APIs.
 * Intrinsic resolution is normalized; layout coordinates remain normalized to
 * the complete source frame. The result is immutable and safe to expose in UI.
 */
export function compareCanvases(source, rendered, options = {}) {
  const config = { ...DEFAULTS, ...options };
  const sourceIntrinsic = sourceSize(source);
  const renderedIntrinsic = sourceSize(rendered);
  const aspect = sourceIntrinsic.width / sourceIntrinsic.height;
  let width;
  let height;
  if (aspect >= 1) {
    width = Math.max(config.minDimension, Math.round(config.maxDimension));
    height = Math.max(config.minDimension, Math.round(width / aspect));
  } else {
    height = Math.max(config.minDimension, Math.round(config.maxDimension));
    width = Math.max(config.minDimension, Math.round(height * aspect));
  }

  const sourceImage = normalizedImageData(source, width, height);
  const renderedImage = normalizedImageData(rendered, width, height);
  const sourceBackground = estimateBackground(sourceImage, config.backgroundPatchRatio);
  const renderedBackground = estimateBackground(renderedImage, config.backgroundPatchRatio);
  const sourceForeground = foregroundMask(sourceImage, sourceBackground, config.foregroundThreshold);
  const renderedForeground = foregroundMask(renderedImage, renderedBackground, config.foregroundThreshold);
  const tolerancePx = Math.max(1, Math.min(5,
    Math.round(Math.max(width, height) * config.boundaryToleranceRatio)));

  const foregroundF1 = symmetricF1(
    sourceForeground.mask, sourceForeground.count,
    renderedForeground.mask, renderedForeground.count,
    width, height, tolerancePx,
  );
  const maskIou = foregroundF1 / Math.max(0.0001, 2 - foregroundF1);
  const sourceBoundary = boundaryMask(sourceForeground.mask, width, height);
  const renderedBoundary = boundaryMask(renderedForeground.mask, width, height);
  const boundaryF1 = symmetricF1(
    sourceBoundary.mask, sourceBoundary.count,
    renderedBoundary.mask, renderedBoundary.count,
    width, height, tolerancePx,
  );
  const occupancy = occupancySimilarity(
    sourceForeground.mask, renderedForeground.mask, width, height,
    config.occupancyGridSizes,
  );
  const color = colorSimilarity(
    sourceImage, renderedImage,
    sourceForeground.mask, renderedForeground.mask,
    sourceBackground, renderedBackground,
  );
  const sourceAspect = sourceIntrinsic.width / sourceIntrinsic.height;
  const renderedAspect = renderedIntrinsic.width / renderedIntrinsic.height;
  const aspectRatio = Math.min(sourceAspect, renderedAspect) / Math.max(sourceAspect, renderedAspect);
  const dimensions = Object.freeze({
    maskIou: round(maskIou),
    boundaryF1: round(boundaryF1),
    occupancyGrid: round(occupancy.similarity),
    colorSimilarity: round(color.similarity),
    aspectRatio: round(aspectRatio),
  });
  const score = round(conservativeAggregate(dimensions));

  return Object.freeze({
    score,
    dimensions,
    diagnostics: Object.freeze({
      raster: Object.freeze({ width, height, tolerancePx }),
      source: Object.freeze({
        foregroundPixels: sourceForeground.count,
        foregroundRatio: round(sourceForeground.count / sourceForeground.mask.length),
        foregroundThreshold: round(sourceForeground.threshold),
        background: Object.freeze(sourceBackground.color.map(value => Math.round(value))),
      }),
      rendered: Object.freeze({
        foregroundPixels: renderedForeground.count,
        foregroundRatio: round(renderedForeground.count / renderedForeground.mask.length),
        foregroundThreshold: round(renderedForeground.threshold),
        background: Object.freeze(renderedBackground.color.map(value => Math.round(value))),
      }),
      rawMaskIou: round(rawMaskIou(sourceForeground.mask, renderedForeground.mask)),
      foregroundF1: round(foregroundF1),
      occupancyScales: Object.freeze(occupancy.scales.map(value => round(value))),
      foregroundColorSimilarity: round(color.foreground),
      backgroundColorSimilarity: round(color.background),
      sharedColorPixels: color.shared,
    }),
  });
}

export const analyseVisualFidelity = compareCanvases;

/**
 * Rasterizes an inline SVG locally so its visible result can be compared with
 * a source canvas. This helper is asynchronous because browsers decode SVG
 * images asynchronously; compareCanvases/analyseVisualFidelity themselves are
 * synchronous once both raster sources exist.
 */
export async function rasterizeSvg(svg, width, height) {
  if (typeof XMLSerializer === 'undefined' || typeof Image === 'undefined'
      || typeof URL === 'undefined' || typeof Blob === 'undefined') {
    throw new Error('SVG rasterization needs browser APIs.');
  }
  const intrinsicWidth = Math.round(Number(width || svg?.viewBox?.baseVal?.width
    || svg?.width?.baseVal?.value || 0));
  const intrinsicHeight = Math.round(Number(height || svg?.viewBox?.baseVal?.height
    || svg?.height?.baseVal?.value || 0));
  if (!(intrinsicWidth > 0) || !(intrinsicHeight > 0)) {
    throw new TypeError('SVG rasterization needs a positive width and height.');
  }
  let markup;
  if (typeof svg === 'string') {
    markup = svg;
  } else if (svg?.nodeType === 1) {
    const clone = svg.cloneNode(true);
    if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    if (!clone.getAttribute('width')) clone.setAttribute('width', String(intrinsicWidth));
    if (!clone.getAttribute('height')) clone.setAttribute('height', String(intrinsicHeight));
    markup = new XMLSerializer().serializeToString(clone);
  } else {
    throw new TypeError('SVG rasterization expects an SVG element or SVG markup.');
  }
  const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = url;
    if (typeof image.decode === 'function') await image.decode();
    else await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('The SVG could not be decoded.'));
    });
    const canvas = makeCanvas(intrinsicWidth, intrinsicHeight);
    const context = canvas.getContext('2d', { alpha: true });
    context.drawImage(image, 0, 0, intrinsicWidth, intrinsicHeight);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}
