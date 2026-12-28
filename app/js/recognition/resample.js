// Scaling pictures for the recognition.
//
// Browsers scale pictures in their own way: graphics card, system and browser
// version change single pixels, and with thin lines or small letters that is
// enough to change what is recognised. These computations give the same pixels
// everywhere. Each target pixel is a weighted average of the source pixels
// around it (cubic kernels after Mitchell and Netravali).

/** Cubic kernel with the parameters B and C. */
function cubic(b, c) {
  return (distance) => {
    const x = Math.abs(distance);
    if (x >= 2) return 0;
    return (x < 1
      ? (12 - 9 * b - 6 * c) * x * x * x + (-18 + 12 * b + 6 * c) * x * x + 6 - 2 * b
      : (-b - 6 * c) * x * x * x + (6 * b + 30 * c) * x * x + (-12 * b - 48 * c) * x + 8 * b + 24 * c) / 6;
  };
}
const CRISP = cubic(0, 1 / 2); // keeps thin lines when a picture gets smaller
const SMOOTH = cubic(1 / 3, 1 / 3); // even letter edges when it gets larger

// The kernel grows with the reduction, so no line falls between two samples.
// Beyond this limit thin lines of a large capture would fade away.
const WIDEST = 1.8;

/** Per target pixel: the source pixels it is made of and their weights. */
function samples(sourceSize, targetSize, kernel) {
  const ratio = sourceSize / targetSize, width = Math.min(WIDEST, Math.max(1, ratio));
  return Array.from({ length: targetSize }, (_, target) => {
    const centre = (target + 0.5) * ratio - 0.5, indices = [], weights = [];
    let sum = 0;
    for (let i = Math.ceil(centre - 2 * width); i <= centre + 2 * width; i++) {
      const weight = kernel((i - centre) / width);
      if (!weight) continue;
      indices.push(Math.min(sourceSize - 1, Math.max(0, i))); weights.push(weight); sum += weight;
    }
    return { indices, weights: weights.map(weight => weight / sum) };
  });
}

/** RGBA pixels (Uint8ClampedArray) scaled from w x h to W x H. */
export function scalePixels(source, w, h, W, H) {
  const kernel = W < w ? CRISP : SMOOTH;
  const rowsWide = new Float32Array(W * h * 4), target = new Uint8ClampedArray(W * H * 4);
  samples(w, W, kernel).forEach(({ indices, weights }, x) => {
    for (let y = 0; y < h; y++) {
      const o = (y * W + x) * 4, row = y * w;
      for (let n = 0; n < indices.length; n++) {
        const i = (row + indices[n]) * 4, weight = weights[n];
        rowsWide[o] += source[i] * weight; rowsWide[o + 1] += source[i + 1] * weight;
        rowsWide[o + 2] += source[i + 2] * weight; rowsWide[o + 3] += source[i + 3] * weight;
      }
    }
  });
  const line = new Float64Array(W * 4);
  samples(h, H, kernel).forEach(({ indices, weights }, y) => {
    line.fill(0);
    for (let n = 0; n < indices.length; n++) {
      const start = indices[n] * W * 4, weight = weights[n];
      for (let k = 0; k < line.length; k++) line[k] += rowsWide[start + k] * weight;
    }
    target.set(line, y * W * 4);
  });
  return target;
}

/** RGBA pixels of the part x, y, w x h of a W pixels wide picture. */
function cutPixels(source, W, x, y, w, h) {
  const part = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row++) {
    const from = ((y + row) * W + x) * 4;
    part.set(source.subarray(from, from + w * 4), row * w * 4);
  }
  return part;
}

/**
 * A larger original beside its reduced working copy. `before` and `after` are
 * the working pixels before and after parts were taken out; the same parts are
 * painted over in the original, so both always show the same picture.
 * `view(box, w, h)` returns a canvas with `box` (working coordinates).
 */
export function detailOf(original, srcW, srcH, before, after, W, H) {
  const kx = srcW / W, ky = srcH / H;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = (y * W + x) * 4;
    if (before[p] === after[p] && before[p + 1] === after[p + 1] && before[p + 2] === after[p + 2]) continue;
    const x1 = Math.min(srcW, Math.ceil((x + 1) * kx)), y1 = Math.min(srcH, Math.ceil((y + 1) * ky));
    for (let sy = Math.floor(y * ky); sy < y1; sy++) for (let sx = Math.floor(x * kx); sx < x1; sx++) {
      const q = (sy * srcW + sx) * 4;
      original[q] = after[p]; original[q + 1] = after[p + 1]; original[q + 2] = after[p + 2];
    }
  }
  const view = (box, w, h) => {
    const x = Math.max(0, Math.round(box.x * kx)), y = Math.max(0, Math.round(box.y * ky));
    const cw = Math.max(1, Math.min(srcW - x, Math.round(box.w * kx))), ch = Math.max(1, Math.min(srcH - y, Math.round(box.h * ky)));
    const target = document.createElement('canvas');
    target.width = w; target.height = h;
    target.getContext('2d', { willReadFrequently: true })
      .putImageData(new ImageData(scalePixels(cutPixels(original, srcW, x, y, cw, ch), cw, ch, w, h), w, h), 0, 0);
    return target;
  };
  return { px: original, W: srcW, H: srcH, kx, ky, view };
}

/** New canvas with a part of `canvas`, scaled to W x H. */
export function scaledCanvas(canvas, W, H, { x = 0, y = 0, w = canvas.width, h = canvas.height } = {}) {
  const target = document.createElement('canvas');
  target.width = W; target.height = H;
  const pixels = canvas.getContext('2d').getImageData(x, y, w, h).data;
  target.getContext('2d', { willReadFrequently: true }).putImageData(new ImageData(scalePixels(pixels, w, h, W, H), W, H), 0, 0);
  return target;
}
