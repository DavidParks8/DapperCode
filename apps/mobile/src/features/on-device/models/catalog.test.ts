import {
  LOCAL_MODEL_CATALOG,
  LOCAL_MODEL_FAMILIES,
  localModelDefinition,
  modelLoopCount,
  modelLoopOverrides,
  modelToolResponseBoundary,
  requireLocalModelRuntime,
} from './catalog';
import { modelContextTokens, modelMemoryAdmission, modelMemoryBytes } from './memory';

test('modern families expose real pinned quant choices while existing model identities remain valid', () => {
  expect(LOCAL_MODEL_FAMILIES.map((family) => family.name)).toEqual(
    expect.arrayContaining(['Bonsai 2', 'Qwen3.5', 'Nanbeige4.3', 'Dory 2.0', 'Gemma 4', 'LFM3']),
  );
  expect(new Set(LOCAL_MODEL_CATALOG.map((model) => model.id)).size).toBe(
    LOCAL_MODEL_CATALOG.length,
  );
  for (const model of LOCAL_MODEL_CATALOG) {
    expect(model.id).toMatch(/^[a-z0-9][a-z0-9._-]{0,127}$/);
    expect(model.downloadUrl).toMatch(
      /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[a-f0-9]{40}\/[^/]+\.gguf$/,
    );
    expect(model.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(model.bytes).toBeGreaterThan(0);
    expect(model.minimumDeviceBytes).toBeGreaterThanOrEqual(modelMemoryBytes(model));
    if (model.loops) {
      expect(model.loops.key).toMatch(/^[a-z0-9_.]+$/);
      expect(model.loops.choices.every(Number.isSafeInteger)).toBe(true);
      expect(model.loops.choices).toContain(model.loops.default);
    }
  }
  expect(localModelDefinition('qwen3-1.7b-q4-k-m').sha256).toBe(
    'd2387ca2dbfee2ffabce7120d3770dadca0b293052bc2f0e138fdc940d9bc7b5',
  );
});

test('unsupported ternary packings fail explicitly instead of reaching native inference', () => {
  const unsupported = LOCAL_MODEL_CATALOG.filter((model) => model.runtimeIssue);
  expect(unsupported).toHaveLength(4);
  for (const model of unsupported) {
    expect(() => requireLocalModelRuntime(model)).toThrow('PrismML-specific runtime');
  }
  expect(() => requireLocalModelRuntime(localModelDefinition('bonsai-2-2b-q2-0'))).not.toThrow();
});

test('LFM3 offers pinned text quants with hybrid-state memory admission', () => {
  const models = LOCAL_MODEL_CATALOG.filter((model) => model.family === 'LFM3');
  expect(models.map((model) => model.quantization)).toEqual(['Q4_K_M', 'Q5_K_M', 'Q8_0']);
  const memory = {
    physicalBytes: 4 * 1024 ** 3,
    availableBytes: 3.5 * 1024 ** 3,
    isSimulator: false,
  };
  for (const model of models) {
    expect(model.sourceUrl).toBe('https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF');
    expect(model.downloadUrl).toContain('/resolve/cd0c74c575b5c416f3011b5b4c298077f26ca8c2/');
    expect(model.license).toBe('LFM Open License v1.0');
    expect(model.contextTokens).toBe(4096);
    expect(model.maxContextTokens).toBe(262144);
    // Eleven attention layers, four KV heads, 128 dimensions, K+V in FP16.
    expect(model.kvBytesPerToken).toBe(11 * 4 * 128 * 2 * 2);
    expect(model.stateCacheBytes).toBe(128 * 1024 ** 2);
    expect(modelMemoryAdmission(model, memory).status).toBe('ready');
    expect(
      modelContextTokens(model, { ...memory, availableBytes: modelMemoryBytes(model, 32768) }),
    ).toBe(32768);
    expect(
      modelMemoryAdmission(model, { ...memory, availableBytes: modelMemoryBytes(model) - 1 })
        .status,
    ).toBe('memory_pressure');
    expect(() => requireLocalModelRuntime(model)).not.toThrow();
  }
  expect(localModelDefinition('lfm3-1.7b-q4-k-m').sha256).toBe(
    '3793e1e6e2266919d6e015287221b41100175a98eddaba92e111aed3b05c93c4',
  );
});

test('Qwen3.5 4B Q4_K_M is a pinned hybrid-attention Qwen3.5 entry with matching memory admission', () => {
  const model = localModelDefinition('qwen35-4b-q4-k-m');
  expect(model).toMatchObject({
    name: 'Qwen3.5 4B',
    family: 'Qwen3.5',
    parameters: '4B',
    quantization: 'Q4_K_M',
    sourceUrl: 'https://huggingface.co/ggml-org/Qwen3.5-4B-GGUF',
    downloadUrl:
      'https://huggingface.co/ggml-org/Qwen3.5-4B-GGUF/resolve/8d43d974efc48399cb58957ad49c8b26bf5a109c/Qwen3.5-4B-Q4_K_M.gguf',
    sha256: '217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14',
    bytes: 3032091584,
    license: 'Apache-2.0',
    contextTokens: 4096,
    maxContextTokens: 262144,
    // Eight full-attention layers (every fourth of 32 blocks); four KV heads each; 256-wide K and V; FP16 K + V.
    kvBytesPerToken: 8 * 4 * 256 * 2 * 2,
    workingBytes: 402653184,
    // Hybrid recurrent/full-attention model: prompt-state checkpoints need a budget.
    stateCacheBytes: 134217728,
    minimumDeviceBytes: 8 * 1024 ** 3,
    recommended: false,
  });
  expect(model.thinking).not.toBe(true);
  expect(model.runtimeIssue).toBeUndefined();
  expect(() => requireLocalModelRuntime(model)).not.toThrow();
  // FP16 KV at the usable minimum context plus working, state-cache, reserve, and weights.
  expect(modelMemoryBytes(model)).toBe(4_105_833_408);
  const memory = {
    physicalBytes: model.minimumDeviceBytes,
    availableBytes: modelMemoryBytes(model),
    isSimulator: false,
  };
  expect(modelMemoryAdmission(model, memory).status).toBe('ready');
  expect(modelMemoryAdmission(model, { ...memory, physicalBytes: 4 * 1024 ** 3 }).status).toBe(
    'unsupported',
  );
  expect(modelMemoryAdmission(model, { ...memory, availableBytes: 1 }).status).toBe(
    'memory_pressure',
  );
});

test('Nanbeige4.3 offers pinned looped-transformer text quants with matching memory admission', () => {
  const models = LOCAL_MODEL_CATALOG.filter((model) => model.family === 'Nanbeige4.3');
  expect(models.map((model) => model.quantization)).toEqual(['Q4_K_M', 'Q6_K', 'Q8_0']);
  const q4 = localModelDefinition('nanbeige43-3b-q4-k-m');
  const q6 = localModelDefinition('nanbeige43-3b-q6-k');
  const q8 = localModelDefinition('nanbeige43-3b-q8-0');
  expect(q4).toMatchObject({
    name: 'Nanbeige4.3 3B',
    family: 'Nanbeige4.3',
    parameters: '3B',
    quantization: 'Q4_K_M',
    sha256: '13e6af49c47760a4f05cb438ca6d0828ff351f937e9f3fd78ae87a54b23c67d8',
    bytes: 2793675360,
    minimumDeviceBytes: 8 * 1024 ** 3,
    recommended: false,
  });
  expect(q6).toMatchObject({
    sha256: '5d89fb9600b8ffa82a5291f13b5f1f7f6a3ff38d1c6158668621fbbff4bfca1c',
    bytes: 3722832480,
    minimumDeviceBytes: 12 * 1024 ** 3,
    recommended: false,
  });
  expect(q8).toMatchObject({
    sha256: 'ce7e36fe9782fbe45d960d3dcca0fce46026b7cffdc7c209ddb8b10b75aad097',
    bytes: 4434786912,
    minimumDeviceBytes: 12 * 1024 ** 3,
    recommended: false,
  });
  for (const model of models) {
    expect(model.sourceUrl).toBe('https://huggingface.co/Nanbeige/Nanbeige4.3-3B-GGUF');
    expect(model.downloadUrl).toContain('/resolve/fe50591c889c2beeb957f0bc39a9bec23783846f/');
    expect(model.license).toBe('Apache-2.0');
    expect(model.contextTokens).toBe(4096);
    expect(model.maxContextTokens).toBe(524288);
    // 22 physical blocks looped twice (44 logical KV layers), 8 KV heads, 128-wide FP16 K + V.
    expect(model.kvBytesPerToken).toBe(22 * 2 * 8 * 128 * 2 * 2);
    expect(model.workingBytes).toBe(402653184);
    expect(model.stateCacheBytes).toBe(0);
    expect(model.thinking).not.toBe(true);
    expect(model.runtimeIssue).toBeUndefined();
    expect(() => requireLocalModelRuntime(model)).not.toThrow();
    const memory = {
      physicalBytes: model.minimumDeviceBytes,
      availableBytes: modelMemoryBytes(model),
      isSimulator: false,
    };
    expect(modelMemoryAdmission(model, memory).status).toBe('ready');
    expect(
      modelContextTokens(model, {
        physicalBytes: 16 * 1024 ** 3,
        availableBytes: modelMemoryBytes(model, 32768),
        isSimulator: false,
      }),
    ).toBe(32768);
    expect(modelMemoryAdmission(model, { ...memory, availableBytes: 1 }).status).toBe(
      'memory_pressure',
    );
  }
  expect(modelMemoryBytes(q4)).toBe(4_337_179_232);
  expect(
    modelMemoryAdmission(q4, {
      physicalBytes: 6 * 1024 ** 3,
      availableBytes: modelMemoryBytes(q4),
      isSimulator: false,
    }).status,
  ).toBe('unsupported');
  expect(
    modelMemoryAdmission(q6, {
      physicalBytes: 8 * 1024 ** 3,
      availableBytes: modelMemoryBytes(q6),
      isSimulator: false,
    }).status,
  ).toBe('unsupported');
});

test('Dory 2.0 4B is pinned, reasoning-enabled, and keeps a fixed KV budget across all loops', () => {
  const model = localModelDefinition('dory20-4b-q4-k-m');
  expect(model).toMatchObject({
    name: 'Dory 2.0 4B',
    family: 'Dory 2.0',
    parameters: '4B',
    quantization: 'Q4_K_M',
    sourceUrl: 'https://huggingface.co/maternion/Nemotron-Labs-Dory2.0-4B-GGUF',
    downloadUrl:
      'https://huggingface.co/maternion/Nemotron-Labs-Dory2.0-4B-GGUF/resolve/c03d41ae9472091488916d2a7d54158441ac4242/NVIDIA-Nemotron-Labs-Dory2.0-4B-Q4_K_M.gguf',
    sha256: 'a782d2bdb37387081cf9e2b94df92892eb7fcb6bcf78dc44162465c58e90b490',
    bytes: 2763146464,
    license: 'OpenMDW-1.1',
    contextTokens: 4096,
    maxContextTokens: 262144,
    // 2 input + 3 shared recurrent + 1 output attention layer; 8 KV heads, 128-wide FP16 K/V.
    kvBytesPerToken: 6 * 8 * 128 * 2 * 2,
    workingBytes: 512 * 1024 ** 2,
    stateCacheBytes: 128 * 1024 ** 2,
    minimumDeviceBytes: 8 * 1024 ** 3,
    thinking: true,
    loops: {
      key: 'dory2.num_loops',
      choices: [1, 2, 3, 4],
      default: 2,
      kvOverrides: ['dory2.recurrent_kv_cache_mode=str:last_loop'],
      legacyPreferenceKey: 'doryNumLoops',
    },
    sampling: { temperature: 1, topP: 0.95 },
  });
  expect(model.runtimeIssue).toBeUndefined();
  expect(() => requireLocalModelRuntime(model)).not.toThrow();
  expect(modelMemoryBytes(model)).toBe(3_937_551_584);
  const memory = {
    physicalBytes: 8 * 1024 ** 3,
    availableBytes: modelMemoryBytes(model),
    isSimulator: false,
  };
  expect(modelMemoryAdmission(model, memory).status).toBe('ready');
  expect(
    modelMemoryAdmission(model, { ...memory, availableBytes: modelMemoryBytes(model) - 1 }).status,
  ).toBe('memory_pressure');
  expect(modelMemoryAdmission(model, { ...memory, physicalBytes: 6 * 1024 ** 3 }).status).toBe(
    'unsupported',
  );
  expect(model.loops?.choices).toEqual([1, 2, 3, 4]);
  expect(modelLoopCount(model)).toBe(2);
  for (const value of model.loops?.choices ?? []) {
    expect(modelLoopCount(model, value)).toBe(value);
  }
  for (const value of [0, 5, 2.5, '2', null, undefined]) {
    if (value !== undefined) {
      expect(() => modelLoopCount(model, value)).toThrow('whole number between 1 and 4');
    }
  }
});

test('loop choices and native overrides are driven by each model’s metadata', () => {
  const model = {
    ...localModelDefinition('qwen3-1.7b-q4-k-m'),
    family: 'Fixture',
    loops: {
      key: 'fixture.recurrence',
      choices: [1, 3, 5],
      default: 3,
      kvOverrides: ['fixture.recurrence=int:99', 'fixture.cache=str:shared'],
    },
  };
  expect(modelLoopCount(model)).toBe(3);
  expect(modelLoopOverrides(model, 5)).toEqual([
    'fixture.recurrence=int:5',
    'fixture.cache=str:shared',
  ]);
  expect(() => modelLoopCount(model, 2)).toThrow('Fixture loops must be one of: 1, 3, 5');
  expect(() => modelLoopCount({ ...model, loops: { ...model.loops, default: 2 } })).toThrow(
    'Fixture loop metadata is invalid',
  );
  expect(modelLoopOverrides(localModelDefinition('qwen3-1.7b-q4-k-m'), 4)).toBeUndefined();
  expect(modelToolResponseBoundary('dory20-4b-q4-k-m')).toBe(true);
  expect(modelToolResponseBoundary('lfm3-1.7b-q4-k-m')).toBe(true);
  expect(modelToolResponseBoundary('nanbeige43-3b-q4-k-m')).toBe(true);
  expect(modelToolResponseBoundary('qwen3-1.7b-q4-k-m')).toBe(false);
});

test('catalog licenses retain publisher terms and family copy never refers to another page', () => {
  for (const model of LOCAL_MODEL_CATALOG) {
    expect(model.license).toBe(
      model.family === 'LFM3'
        ? 'LFM Open License v1.0'
        : model.family === 'Dory 2.0'
          ? 'OpenMDW-1.1'
          : 'Apache-2.0',
    );
  }
  for (const family of LOCAL_MODEL_FAMILIES) {
    expect(family.description).not.toMatch(/next page/i);
  }
});
