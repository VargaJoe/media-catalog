import { officialOrigins } from './routing.mjs';

export function analyticsConfig(environment, release) {
  if (!release.final || release.origin !== officialOrigins.en || release.hungarianOrigin !== officialOrigins.hu
      || environment.GA4_STREAM_CONFIGURED !== 'true') return null;

  const measurementId = environment.GA4_MEASUREMENT_ID;
  const appName = environment.GA4_APP_NAME;
  if (measurementId !== 'G-V26X7NBFRV' || appName !== 'media-catalog') return null;

  return { measurementId, appName, origins: officialOrigins };
}
