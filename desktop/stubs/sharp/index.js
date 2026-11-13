// Packaging stub for sharp (D11).
//
// transformers' node bundle requires sharp at module scope for its image
// pipeline (`src/utils/image.js`). The desktop app only runs text
// feature-extraction (local embedder), so sharp is dead weight — and shipping
// the WSL-installed copy would put linux-x64 `.node` binaries in a Windows
// package. This stub keeps the unconditional require resolvable; any accidental
// image call fails loudly instead of loading the wrong native binding.
"use strict";

function sharp() {
  throw new Error(
    "sharp is not bundled in the NutriBuddy desktop build; " +
      "image preprocessing is not used by the local text embedder.",
  );
}

sharp.default = sharp;
module.exports = sharp;
