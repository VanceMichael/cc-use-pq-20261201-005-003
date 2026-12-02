import type {Asset, FitProfile} from './contracts.js';

/**
 * Returns the adaptation gaps between a registered asset and the recorded
 * assessment. An empty list means the asset can be used for the case.
 */
export function mismatch(asset: Asset, expected: FitProfile): string[] {
  const result: string[] = [];
  if (asset.kind !== expected.kind) {
    result.push('kind');
  }
  if (asset.widthMm < expected.minWidthMm || asset.widthMm > expected.maxWidthMm) {
    result.push('width');
  }
  if (asset.loadKg < expected.loadKg) {
    result.push('rated-load');
  }
  for (const feature of expected.requiredFeatures) {
    if (!asset.features.includes(feature)) {
      result.push('missing-feature:' + feature);
    }
  }
  return result;
}
