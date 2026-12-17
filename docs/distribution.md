# Distribution checklist

Read the [code terms](../LICENSE), [creative materials terms](../licenses/MediaCatalog-artwork.txt)
and [NOTICE](../NOTICE.md). A skin's rendering logic is code. Its artwork and
original visual design are separate. User data, third-party covers and external
components remain subject to their own terms.

The public grant covers noncommercial use only. Obtain separate prior
written permission from the relevant rights holders before using Media
Catalog in a business or providing paid services involving it. Giving
away the application does not authorize commercial hosting or support.

## Check the files recipients will receive

- Follow the [build guide](beta-packaging.md) for native packages. Verify the
  three documents above under `MediaCatalog/` in the Windows ZIP and
  `assets/beta/` in the Android beta APK. Verify the packaged
  `build-manifest.json` and `THIRD_PARTY_NOTICES/inventory.json` against the
  source revision, included files and recorded hashes.
- Generate browser recognition assets with `npm run build:photo-ocr`. Check
  [recognition notices](licenses/PHOTO-THIRD-PARTY-NOTICES.md), the generated
  `static/terms.txt` used by the app and the site's own terms file against
  the corresponding source. Check the actual downloaded packages separately.
- Inspect the [server image](docker-release.md), including each exported
  runtime layer. Check the compiled modules, browser assets, project terms,
  installed package notices and supplements.
- Review resolved versions, required attribution, source and replacement rights
  for the components actually included. Check Linux OpenCV video libraries,
  system packages, Android runtime and API terms, and Windows native libraries.
  Supply applicable third-party source and other required materials alongside
  the notices. Preserve original grants and component notices.

This product includes software developed by the FreeType Project
(https://www.freetype.org/).

## Supply matching source

When redistributing under the code license, supply the matching editable
code, changes, build scripts, dependency information and instructions at
no charge. Include them or provide recipients a working free download for
the duration of distribution. This includes browser code. Use the build
commit and input hashes to identify the correct source, then verify that
recipients can actually retrieve it. Replace protected artwork before
distributing a modified application unless authorized. Keep credentials,
signing keys and personal data out of source deliveries.
