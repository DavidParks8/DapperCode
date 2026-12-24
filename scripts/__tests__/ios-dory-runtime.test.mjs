import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(new URL('../../apps/mobile/package.json', import.meta.url));
const runtime = path.dirname(require.resolve('llama.rn/package.json'));
const read = (file) => readFileSync(path.join(runtime, file), 'utf8');

test('Dory native builds compile the patched core and expose model metadata overrides', () => {
  const pod = read('llama-rn.podspec');
  assert.match(pod, /s\.source_files = "ios\/\*\.{h,m,mm}", "ios\/rnllama\/\*\.mm"/);
  assert.match(pod, /RNLLAMA_BUILD_FROM_SOURCE/);
  assert.doesNotMatch(pod, /s\.vendored_frameworks/);
  assert.match(read('vendor/llama.cpp/src/llama-arch.cpp'), /LLM_ARCH_DORY2,.*"dory2"/);
  assert.match(read('vendor/llama.cpp/src/models/dory2.cpp'), /n_loops > max_loops/);
  assert.match(read('cpp/jsi/JSIParams.cpp'), /model_kv_overrides/);
  assert.match(read('src/types.ts'), /model_kv_overrides\?: string\[\]/);
});

test('Dory embedded Metal source matches the patched rectangular GDN kernel', () => {
  const metal = 'vendor/llama.cpp/ggml/src/ggml-metal/';
  const kernel = read(`${metal}kernels/gated_delta_net.metal`);
  const common = read(`${metal}kernels/common.h`);
  const ggml = read('vendor/llama.cpp/ggml/src/ggml-common.h');
  const impl = read(`${metal}ggml-metal-impl.h`);
  const headers = ['dequantize.h', 'quantize.h', 'fa_common.metal', 'fa_vec_common.metal']
    .filter((name) => kernel.includes(`#include "${name}"`))
    .map((name) => read(`${metal}kernels/${name}`))
    .join('');
  const flattened = (common + headers + kernel)
    .split('\n')
    .flatMap((line) => {
      if (line.includes('__embed_ggml-common.h__')) {
        return ggml.trimEnd().split('\n');
      }
      if (line.includes('#include "ggml-metal-impl.h"')) {
        return impl.trimEnd().split('\n');
      }
      if (
        /#include "(common.h|dequantize.h|quantize.h|fa_common.metal|fa_vec_common.metal)"|#pragma once/.test(
          line,
        )
      ) {
        return [];
      }
      return [line];
    })
    .join('\n');
  const assembly = read(`${metal}ggml-metal-embed-gated_delta_net.s`);
  const embedded = Buffer.concat(
    assembly
      .split('\n')
      .filter((line) => line.startsWith('.byte '))
      .map((line) =>
        Buffer.from(
          line
            .slice('.byte '.length)
            .split(',')
            .map((byte) => Number.parseInt(byte, 16)),
        ),
      ),
  ).toString();
  assert.equal(embedded, flattened);
  assert.match(kernel, /S_k/);
  assert.match(kernel, /S_v/);
});
