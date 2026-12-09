import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStatusFilterOptions,
  CANONICAL_FLEET_STATUSES,
  CREATION_VISIBLE_STATUSES,
  matchesStatusFilter,
  normalizeStatusFilters,
  statusFiltersAfterCreate,
} from "../src/fleetStatusFilter.ts";

test("status filter defaults unrestricted and supports multi-select matching", () => {
  assert.deepEqual(normalizeStatusFilters(undefined), []);
  assert.deepEqual(normalizeStatusFilters([]), []);
  assert.equal(matchesStatusFilter("已就绪", []), true);
  assert.equal(matchesStatusFilter("开机中", []), true);
  assert.equal(matchesStatusFilter("服务已关闭", []), true);

  const selected = normalizeStatusFilters(["已就绪", "开机中", "已就绪"]);
  assert.deepEqual(selected, ["已就绪", "开机中"]);
  assert.equal(matchesStatusFilter("已就绪", selected), true);
  assert.equal(matchesStatusFilter("开机中", selected), true);
  assert.equal(matchesStatusFilter("服务已关闭", selected), false);
});

test("legacy single-bucket status values migrate to exact service status labels", () => {
  assert.deepEqual(normalizeStatusFilters("ready"), ["已就绪"]);
  assert.deepEqual(normalizeStatusFilters("stopped"), ["服务已关闭", "已关机"]);
  assert.ok(normalizeStatusFilters("progress").includes("开机中"));
  assert.ok(normalizeStatusFilters("progress").includes("发布中"));
  assert.ok(normalizeStatusFilters("error").includes("同步失败"));
});

test("filter options match exact service status labels and retain counts and unknown live statuses", () => {
  const live = [
    { label: "已就绪", variant: "success" },
    { label: "已就绪", variant: "success" },
    { label: "开机中", variant: "info", animated: true },
    { label: "自定义状态", variant: "warning" },
  ];
  const options = buildStatusFilterOptions(live, ["服务已关闭"]);
  for (const canonical of CANONICAL_FLEET_STATUSES) {
    assert.ok(options.some((item) => item.value === canonical.label && item.label === canonical.label));
  }
  const ready = options.find((item) => item.value === "已就绪");
  assert.equal(ready?.description, "2");
  const starting = options.find((item) => item.value === "开机中");
  assert.equal(starting?.description, "1");
  assert.ok(options.some((item) => item.value === "自定义状态" && item.description === "1"));
});

test("post-creation filter guarantees newly created starting services are visible", () => {
  assert.deepEqual(statusFiltersAfterCreate([]), []);
  assert.deepEqual(statusFiltersAfterCreate(["已就绪"]), []);
  assert.deepEqual(statusFiltersAfterCreate(["服务已关闭"]), []);
  assert.deepEqual(statusFiltersAfterCreate([...CREATION_VISIBLE_STATUSES]), [...CREATION_VISIBLE_STATUSES]);
  for (const status of CREATION_VISIBLE_STATUSES) {
    assert.equal(matchesStatusFilter(status, statusFiltersAfterCreate(["已就绪"])), true);
  }
});
