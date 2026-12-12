import { deserializeDesign } from './storage.js';
import { renderAddressLayer } from './renderAddress.js';
import { renderBigTextLayer } from './renderBigText.js';
import { renderImageLayer, makeDitherCache } from './renderImage.js';
import { renderTextLayer } from './renderText.js';
import { renderFillLayer } from './renderFill.js';
import { renderShapeLayer } from './renderShape.js';
import { xorComposite } from './composite.js';

// Fallback dimensions when an exported design predates the labelW/labelH
// fields being stored explicitly. Match the default PRESETS list.
const FALLBACK_PRESETS = [
  { w: 570, h: 406 },
  { w: 832, h: 406 },
  { w: 832, h: 609 },
  { w: 457, h: 406 },
  { w: 457, h: 254 },
];

function deriveLabelDims(design) {
  if (Number.isFinite(design.labelW) && Number.isFinite(design.labelH)) {
    return { labelW: design.labelW, labelH: design.labelH };
  }
  const idx = design.presetIdx ?? 0;
  const fallback = FALLBACK_PRESETS[idx];
  if (fallback) return { labelW: fallback.w, labelH: fallback.h };
  // Custom preset: derive from inches × printer DPI.
  const w = Math.round((design.customW ?? 4.0) * 203);
  const h = Math.round((design.customH ?? 2.0) * 203);
  return { labelW: w, labelH: h };
}

/**
 * Render one layer onto its own label-sized offscreen canvas. The single
 * dispatch for every path that draws a design — on-screen preview, Gallery
 * export and bulk printing — so they can't drift apart. Returns the layer
 * renderer's result (text layers report their measured size).
 */
export function renderLayer(off, layer, ditherCache, gammaCorrect) {
  switch (layer.type) {
    case 'bigtext': return renderBigTextLayer(off, layer);
    case 'address': return renderAddressLayer(off, layer);
    case 'image':   return renderImageLayer(off, layer, ditherCache, gammaCorrect);
    case 'fill':    return renderFillLayer(off, layer);
    case 'shape':   return renderShapeLayer(off, layer);
    case 'text':    return renderTextLayer(off, layer);
    default:        return undefined;
  }
}

/** Render live layers to a fresh labelW × labelH canvas, pixel-for-pixel what
 *  the Print button reads off the on-screen canvas. */
export async function renderLayersToCanvas(layers, labelW, labelH, gammaCorrect) {
  const offscreenMap = new Map();
  const ditherCache = makeDitherCache();
  for (const layer of layers) {
    if (!layer.visible) continue;
    const off = document.createElement('canvas');
    off.width = labelW;
    off.height = labelH;
    await renderLayer(off, layer, ditherCache, gammaCorrect);
    offscreenMap.set(layer.id, off);
  }
  const final = document.createElement('canvas');
  final.width = labelW;
  final.height = labelH;
  xorComposite(final.getContext('2d'), labelW, labelH, layers, offscreenMap);
  return final;
}

/** Render a serialized design (gallery format) at full label resolution. */
export async function renderDesignToCanvas(design, gammaCorrect) {
  const { layers } = await deserializeDesign(design);
  const { labelW, labelH } = deriveLabelDims(design);
  return renderLayersToCanvas(layers, labelW, labelH, gammaCorrect);
}
