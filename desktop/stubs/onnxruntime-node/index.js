// Packaging stub for onnxruntime-node (D11).
//
// @huggingface/transformers' node bundle runs `require("onnxruntime-node")` at
// module scope even when the runtime backend is onnxruntime-web:
//
//   var onnx_node_default = requireFromHere("onnxruntime-node");
//
// The real package is ~548 MB of native binaries and one of them is a platform
// `.node` that cannot be built for win32 from Linux. src/local/embedder.ts
// installs onnxruntime-web on `Symbol.for("onnxruntime")` before importing
// transformers, so the node backend is never selected; this module only has to
// be importable, not functional.
"use strict";

class UnavailableInferenceSession {
  constructor() {
    throw new Error(
      "onnxruntime-node is not bundled in the NutriBuddy desktop build; " +
        "the local embedder uses the onnxruntime-web WASM backend.",
    );
  }
}

class UnavailableTensor {
  constructor() {
    throw new Error(
      "onnxruntime-node is not bundled in the NutriBuddy desktop build; " +
        "the local embedder uses the onnxruntime-web WASM backend.",
    );
  }
}

module.exports = {
  env: {},
  InferenceSession: UnavailableInferenceSession,
  Tensor: UnavailableTensor,
};
