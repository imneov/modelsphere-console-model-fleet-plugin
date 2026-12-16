import { describe, expect, it } from "vitest";
import {
  groupDownloadedPaths,
  resolveModelWeightLabel,
  withModelLabelNodeAffinity,
  withoutModelLabelNodeAffinity,
} from "./modelStore";
import type { DownloadedModelFile } from "./api";

const model = {
  name: "qwen3-8b",
  label: "Qwen3-8B",
  catalog: "upstreamv2",
  source: { hf: "Qwen/Qwen3-8B" },
};

describe("resolveModelWeightLabel", () => {
  const files: DownloadedModelFile[] = [
    {
      key: "Qwen-Qwen3-8B-a82fd547",
      name: "Qwen/Qwen3-8B",
      source: "Local",
      node: "h800-36",
      state: "ready",
      eligible: true,
      labelPrefix: "model.modelsphere.dev",
      fullPath: "/mnt/disk0/models/Qwen/Qwen3-8B",
      matchedRecipe: { catalog: "upstreamv2", model: "qwen3-8b" },
    },
    {
      key: "Qwen-Qwen3-8B-unlabeled",
      name: "Qwen/Qwen3-8B",
      source: "Local",
      node: "h100-41",
      state: "ready",
      eligible: false,
      labelPrefix: "model.modelsphere.dev",
      fullPath: "/mnt/disk0/models/custom/Qwen3-8B",
      matchedRecipe: { catalog: "upstreamv2", model: "qwen3-8b" },
    },
  ];

  it("matches eligible downloaded model on preferred GPU nodes by default", () => {
    const resolved = resolveModelWeightLabel(files, model, {
      preferredNodes: new Set(["h800-36"]),
    });
    expect(resolved).toEqual({
      modelKey: "Qwen-Qwen3-8B-a82fd547",
      labelPrefix: "model.modelsphere.dev",
      fullPath: "/mnt/disk0/models/Qwen/Qwen3-8B",
      nodes: ["h800-36"],
    });
  });

  it("skips ineligible entries and does not attach label when preferred GPU nodes lack weights", () => {
    expect(
      resolveModelWeightLabel(files, model, {
        preferredNodes: new Set(["h100-41"]),
      }),
    ).toBeUndefined();
  });

  it("resolves exact localPath when user explicitly selects a downloaded path", () => {
    const resolved = resolveModelWeightLabel(files, model, {
      localPath: "/mnt/disk0/models/Qwen/Qwen3-8B/",
      preferredNodes: new Set(["h100-41"]),
    });
    expect(resolved?.modelKey).toBe("Qwen-Qwen3-8B-a82fd547");

    expect(
      resolveModelWeightLabel(files, model, {
        localPath: "/mnt/disk0/models/custom/Qwen3-8B",
      }),
    ).toBeUndefined();
  });

  it("preserves eligibleNodes and custom labelPrefix in groupDownloadedPaths", () => {
    const grouped = groupDownloadedPaths([
      {
        ...files[0],
        labelPrefix: "custom.example.dev",
      },
    ], model);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({
      key: "Qwen-Qwen3-8B-a82fd547",
      labelPrefix: "custom.example.dev",
      eligible: true,
      eligibleNodes: ["h800-36"],
      matchesModel: true,
    });
  });

  it("injects and replaces model label expressions in required nodeAffinity without touching nodeSelector", () => {
    const first = withModelLabelNodeAffinity(
      {
        affinity: {
          nodeAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: [
                {
                  matchExpressions: [
                    { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
                  ],
                },
              ],
            },
          },
        },
      },
      "model.modelsphere.dev/MiniMaxAI-MiniMax-H3-cd6293c0",
      "ready",
    );
    expect(first.nodeSelector).toBeUndefined();
    const firstTerms = (
      first.affinity as {
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: {
            nodeSelectorTerms: { matchExpressions: { key: string; operator: string; values: string[] }[] }[];
          };
        };
      }
    ).nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
    expect(firstTerms[0].matchExpressions).toEqual([
      { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
      { key: "model.modelsphere.dev/MiniMaxAI-MiniMax-H3-cd6293c0", operator: "In", values: ["ready"] },
    ]);

    // Switching to another model path replaces the old model.modelsphere.dev/* expression instead of ANDing both.
    const second = withModelLabelNodeAffinity(first, "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547", "ready");
    const secondTerms = (
      second.affinity as {
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: {
            nodeSelectorTerms: { matchExpressions: { key: string; operator: string; values: string[] }[] }[];
          };
        };
      }
    ).nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;
    expect(secondTerms[0].matchExpressions).toEqual([
      { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
      { key: "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547", operator: "In", values: ["ready"] },
    ]);
  });

  it("keeps distinct model keys separate when different nodes share the same absolute local path", () => {
    const sharedPathFiles: DownloadedModelFile[] = [
      {
        key: "Model-A-11111111",
        name: "Org/Model-A",
        source: "Local",
        node: "node-a",
        state: "ready",
        eligible: true,
        labelPrefix: "model.modelsphere.dev",
        fullPath: "/weights/current",
        matchedRecipe: { catalog: "upstreamv2", model: "model-a" },
      },
      {
        key: "Model-B-22222222",
        name: "Org/Model-B",
        source: "Local",
        node: "node-b",
        state: "ready",
        eligible: true,
        labelPrefix: "model.modelsphere.dev",
        fullPath: "/weights/current",
        matchedRecipe: { catalog: "upstreamv2", model: "model-b" },
      },
    ];
    const modelB = {
      name: "model-b",
      label: "Model-B",
      catalog: "upstreamv2",
      source: { hf: "Org/Model-B" },
    };

    const grouped = groupDownloadedPaths(sharedPathFiles, modelB);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({
      key: "Model-B-22222222",
      nodes: ["node-b"],
      eligibleNodes: ["node-b"],
      matchesModel: true,
    });
    expect(grouped[1]).toMatchObject({
      key: "Model-A-11111111",
      nodes: ["node-a"],
      eligibleNodes: ["node-a"],
      matchesModel: false,
    });

    expect(
      resolveModelWeightLabel(sharedPathFiles, modelB, {
        preferredNodes: new Set(["node-b"]),
      }),
    ).toEqual({
      modelKey: "Model-B-22222222",
      labelPrefix: "model.modelsphere.dev",
      fullPath: "/weights/current",
      nodes: ["node-b"],
    });

    expect(
      resolveModelWeightLabel(sharedPathFiles, modelB, {
        localPath: "/weights/current",
        preferredNodes: new Set(["node-b"]),
      }),
    ).toEqual({
      modelKey: "Model-B-22222222",
      labelPrefix: "model.modelsphere.dev",
      fullPath: "/weights/current",
      nodes: ["node-b"],
    });

    // If model B at the shared path is ineligible, never fall back to model A's eligible key at the same path.
    const ineligibleB = [sharedPathFiles[0], { ...sharedPathFiles[1], eligible: false }];
    expect(
      resolveModelWeightLabel(ineligibleB, modelB, {
        localPath: "/weights/current",
        preferredNodes: new Set(["node-b"]),
      }),
    ).toBeUndefined();

    // When neither entry matches the catalog model, preferredNodes can disambiguate; otherwise return undefined.
    const unrelatedModel = { name: "model-c", label: "Model-C", catalog: "upstreamv2", source: { hf: "Org/Model-C" } };
    expect(
      resolveModelWeightLabel(sharedPathFiles, unrelatedModel, {
        localPath: "/weights/current",
        preferredNodes: new Set(["node-b"]),
      }),
    ).toMatchObject({ modelKey: "Model-B-22222222", nodes: ["node-b"] });
    expect(
      resolveModelWeightLabel(sharedPathFiles, unrelatedModel, {
        localPath: "/weights/current",
      }),
    ).toBeUndefined();
  });

  it("injects model label into effective PD role affinityReplace while preserving GPU constraints", () => {
    const withPd = withModelLabelNodeAffinity(
      {
        pd: {
          prefill: {
            affinityReplace: {
              nodeAffinity: {
                requiredDuringSchedulingIgnoredDuringExecution: {
                  nodeSelectorTerms: [
                    {
                      matchExpressions: [
                        { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
                      ],
                    },
                  ],
                },
              },
            },
          },
          decode: {
            affinityReplace: {
              nodeAffinity: {
                requiredDuringSchedulingIgnoredDuringExecution: {
                  nodeSelectorTerms: [
                    {
                      matchExpressions: [
                        { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
      },
      "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547",
      "ready",
    );

    const readRoleExprs = (target: Record<string, unknown>, role: "prefill" | "decode") =>
      (
        (target.pd as Record<string, { affinityReplace?: { nodeAffinity?: { requiredDuringSchedulingIgnoredDuringExecution?: { nodeSelectorTerms?: { matchExpressions?: unknown[] }[] } } } }>)[role]
          .affinityReplace?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms?.[0]?.matchExpressions
      );

    expect(readRoleExprs(withPd, "prefill")).toEqual([
      { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
      { key: "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547", operator: "In", values: ["ready"] },
    ]);
    expect(readRoleExprs(withPd, "decode")).toEqual([
      { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
      { key: "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547", operator: "In", values: ["ready"] },
    ]);

    // Also propagates to PD affinityReplace defined only in baseValues (e.g. catalog defaults in previewMember).
    const fromBase = withModelLabelNodeAffinity(
      {},
      "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547",
      "ready",
      {
        baseValues: {
          pd: {
            prefill: {
              affinityReplace: {
                nodeAffinity: {
                  requiredDuringSchedulingIgnoredDuringExecution: {
                    nodeSelectorTerms: [
                      { matchExpressions: [{ key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H100"] }] },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    );
    expect(readRoleExprs(fromBase, "prefill")).toEqual([
      { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H100"] },
      { key: "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547", operator: "In", values: ["ready"] },
    ]);
  });

  it("removes only the tracked automatic model label while preserving unrelated user and GPU affinity", () => {
    const initial = {
      affinity: {
        podAntiAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 10 }] },
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: {
            nodeSelectorTerms: [
              {
                matchExpressions: [
                  { key: "topology.kubernetes.io/zone", operator: "In", values: ["az-1"] },
                  { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
                  { key: "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547", operator: "In", values: ["ready"] },
                ],
              },
            ],
          },
        },
      },
      pd: {
        prefill: {
          affinityReplace: {
            nodeAffinity: {
              requiredDuringSchedulingIgnoredDuringExecution: {
                nodeSelectorTerms: [
                  {
                    matchExpressions: [
                      { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
                      { key: "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547", operator: "In", values: ["ready"] },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    };

    const cleaned = withoutModelLabelNodeAffinity(
      initial,
      "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547",
      "ready",
    );
    expect(
      (cleaned.affinity as { podAntiAffinity?: unknown }).podAntiAffinity,
    ).toEqual({ preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 10 }] });
    expect(
      (cleaned.affinity as { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: { matchExpressions: unknown[] }[] } } })
        .nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions,
    ).toEqual([
      { key: "topology.kubernetes.io/zone", operator: "In", values: ["az-1"] },
      { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
    ]);
    expect(
      (cleaned.pd as { prefill: { affinityReplace: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: { matchExpressions: unknown[] }[] } } } } })
        .prefill.affinityReplace.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions,
    ).toEqual([
      { key: "nvidia.com/gpu.product", operator: "In", values: ["NVIDIA-H800"] },
    ]);

    // When the removed expression was the sole term, clean up empty affinity objects completely.
    const onlyAuto = withModelLabelNodeAffinity({}, "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547", "ready");
    expect(
      withoutModelLabelNodeAffinity(onlyAuto, "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547", "ready"),
    ).toEqual({});
  });

  it("rejects contradictory matchedRecipe and bare basename-only matches when auto-resolving weights", () => {
    const contradictoryAndBasename: DownloadedModelFile[] = [
      {
        key: "QuantizedOrg-Qwen3-8B-deadbeef",
        name: "QuantizedOrg/Qwen3-8B",
        source: "Local",
        node: "h800-36",
        state: "ready",
        eligible: true,
        labelPrefix: "model.modelsphere.dev",
        fullPath: "/weights/QuantizedOrg/Qwen3-8B",
        matchedRecipe: { catalog: "quantized", model: "qwen3-8b-quantized" },
      },
      {
        key: "OtherOrg-Qwen3-8B-cafebabe",
        name: "OtherOrg/Qwen3-8B",
        source: "Local",
        node: "h800-36",
        state: "ready",
        eligible: true,
        labelPrefix: "model.modelsphere.dev",
        fullPath: "/weights/OtherOrg/Qwen3-8B",
      },
    ];
    expect(
      resolveModelWeightLabel(contradictoryAndBasename, model, {
        preferredNodes: new Set(["h800-36"]),
      }),
    ).toBeUndefined();

    // Full org/name match without matchedRecipe still resolves cleanly when unambiguous.
    const exactOrgMatch: DownloadedModelFile[] = [
      ...contradictoryAndBasename,
      {
        key: "Qwen-Qwen3-8B-a82fd547",
        name: "Qwen/Qwen3-8B",
        source: "Local",
        node: "h800-36",
        state: "ready",
        eligible: true,
        labelPrefix: "model.modelsphere.dev",
        fullPath: "/weights/Qwen/Qwen3-8B",
      },
    ];
    expect(
      resolveModelWeightLabel(exactOrgMatch, model, {
        preferredNodes: new Set(["h800-36"]),
      }),
    ).toMatchObject({
      modelKey: "Qwen-Qwen3-8B-a82fd547",
      fullPath: "/weights/Qwen/Qwen3-8B",
    });
  });

  it("existingOnly mode updates top-level required nodeAffinity YAML edits without creating affinity where absent", () => {
    const withoutAffinity = withModelLabelNodeAffinity(
      { env: [{ name: "FOO", value: "bar" }] },
      "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547",
      "ready",
      { existingOnly: true },
    );
    expect(withoutAffinity).toEqual({ env: [{ name: "FOO", value: "bar" }] });

    const withZoneAffinity = withModelLabelNodeAffinity(
      {
        affinity: {
          nodeAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: [
                {
                  matchExpressions: [
                    { key: "topology.kubernetes.io/zone", operator: "In", values: ["az-1"] },
                  ],
                },
              ],
            },
          },
        },
      },
      "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547",
      "ready",
      { existingOnly: true },
    );
    expect(
      (withZoneAffinity.affinity as { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: { matchExpressions: unknown[] }[] } } })
        .nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions,
    ).toEqual([
      { key: "topology.kubernetes.io/zone", operator: "In", values: ["az-1"] },
      { key: "model.modelsphere.dev/Qwen-Qwen3-8B-a82fd547", operator: "In", values: ["ready"] },
    ]);
  });
});
