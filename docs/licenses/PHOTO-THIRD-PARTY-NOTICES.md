# Browser book photo recognition third-party notices

Generated static/photo-ocr and native client copies contain the following unchanged third-party software/model assets. The pinned npm lockfile and generated manifest record versions, bytes and SHA256 values. No license download is required at runtime or build time.

| Asset | Origin / pinned version | License included in generated folder |
| --- | --- | --- |
| Tesseract JavaScript API/worker | naptha/tesseract.js 7.0.0 | TESSERACT-LICENSE.md, TESSERACT-BUNDLE-LICENSE.txt, TESSERACT-WORKER-LICENSE.txt |
| Tesseract WebAssembly cores | tesseract.js-core 7.0.0 | TESSERACT-CORE-LICENSE |
| Hungarian/English integer language data | @tesseract.js-data/hun and eng 1.0.0, 4.0.0_best_int; tessdata_best | TESSDATA-LICENSE (Apache-2.0) |
| ZXing JS wrapper | Sec-ant/zxing-wasm 3.1.5 | ZXING-LICENSE (MIT, Copyright Ze-Zheng Wu) |
| ZXing reader WASM C++ | zxing-cpp commit 2ecec3f5be0ee803f6e14a5a2c7028c0cfe525b4 | ZXING-CPP-LICENSE (Apache-2.0) |
| ZXing WASM C++ binding | zxing-wasm v3.1.5 src/cpp/ZXingWasm.cpp | ZXING-WASM-CPP-LICENSE (Apache-2.0; Copyright 2016 Nu-book Inc., 2023 Axel Waggershauser, 2023 Ze-Zheng Wu) |

Upstream source pointers: https://github.com/naptha/tesseract.js; https://github.com/naptha/tesseract.js-core; https://github.com/tesseract-ocr/tessdata_best; https://github.com/Sec-ant/zxing-wasm/tree/v3.1.5; https://github.com/zxing-cpp/zxing-cpp/tree/2ecec3f5be0ee803f6e14a5a2c7028c0cfe525b4. Only the reader is shipped, not the writer/full bundle.
