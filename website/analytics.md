# Optional website analytics

The build can enable GA4 on the public home and privacy pages of
`media-catalog.vargajoe.eu` and `media-catalog.vargajoe.hu`. The exact HTTPS host,
page and language are checked in the browser before the settings link appears.
Preview builds keep measurement disabled.

## Production settings

Add these public settings to the Netlify **Production** deploy context with
**Builds** scope.

| Build variable | Value |
| --- | --- |
| `MEDIA_CATALOG_SITE_ORIGIN` | `https://media-catalog.vargajoe.eu` |
| `MEDIA_CATALOG_SITE_ORIGIN_HU` | `https://media-catalog.vargajoe.hu` |
| `GA4_MEASUREMENT_ID` | `G-V26X7NBFRV` |
| `GA4_APP_NAME` | `media-catalog` |
| `GA4_STREAM_CONFIGURED` | `true` once the shared stream uses manual events |

Keep Enhanced Measurement off on the shared stream to avoid duplicate views
and automatic click and download events. Keep Google Signals
and ads features disabled. The builder omits the tag loader and cookie
preferences link if any analytics setting is absent or mismatched.

## Consent and events

The local script loads Google’s tag only after acceptance. It grants analytics
storage and keeps `ad_storage`, `ad_user_data` and `ad_personalization` denied.
It sets `send_page_view: false` globally before tag initialization and on the
stream config, then sends one explicit `page_view`.

The shared `consent.js` runs before the analytics adapter. The footer’s **Cookie preferences** link reopens the chooser and shows the saved choice. Decline sets the stream opt-out, clears visible GA cookies and stops further events. Every event rechecks the shared choice before sending.

The versioned `vj-consent` cookie lasts 180 days and is shared across VargaJoe sites under `.vargajoe.hu`, separately from `.vargajoe.eu`, with Path=/, Secure and SameSite=Lax. Explicit choices also write `vj-consent-explicit` with the same flags and lifetime, protecting an explicit denial from a racing legacy import. Legacy host-local `vj-consent` / `vj_analytics_consent` localStorage values are imported once only when no shared choice exists, then removed. Language links do not transfer consent; stale `vj_consent` URL grants are stripped and never accepted.

Only participating public VargaJoe websites use this shared preference; private applications and account areas remain outside analytics scope. During one-time migration, optional `vj-consent-legacy-denied` protects an imported denial against racing old grants until the migration sunset on 24 May 2027 at the latest. An explicit choice always takes precedence. This guard uses the same domain, path, Secure and SameSite flags. The common module reserves host-only `vj-consent-local*` names for nonproduction UI, isolating official-host HTTP and alternate-port visits from production cookies; this site's analytics adapter does not initialize consent there.

| Event | Trigger and data |
| --- | --- |
| `page_view` | One per eligible document after acceptance. Sends the page origin and public path, the fixed title `Home` or `Privacy`, and the referrer origin. |
| `download_click` | Windows ZIP and Android APK links send the destination hostname, platform (`windows-x64` or `android`) and release version. The checksum file sends the destination hostname alone. |
| `outbound_click` | Other external links send the destination hostname. |

Events also carry `app_name` and `lang`. Language switches and in-page links
produce no custom click event. Page query strings, fragments, download URLs,
file names and MEGA keys are excluded from event data.

The website Node tests check the output, consent and event commands with a
stubbed tag. Verify the Google tag, revocation and both language switches
on the deployed site.

[Google’s guidance on manual page views](https://developers.google.com/analytics/devguides/collection/ga4/views) ·
[Programmatic opt-out](https://developers.google.com/tag-platform/security/guides/privacy) ·
[GA4 Content Security Policy](https://developers.google.com/tag-platform/security/guides/csp)
