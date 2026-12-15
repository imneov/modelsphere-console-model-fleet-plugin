import assert from "node:assert/strict";
import test from "node:test";
import {
  buildShowcaseStatusFilterOptions,
  buildStatusFilterOptions,
  classifyFleetStatus,
  DEFAULT_FLEET_STATUS_FILTER,
  DEFAULT_SHOWCASE_STATUS_FILTER,
  FLEET_STATUS_FILTER_BUCKETS,
  matchesStatusFilter,
  normalizeShowcaseStatusFilter,
  normalizeStatusFilter,
  statusFilterAfterCreate,
} from "../src/fleetStatusFilter.ts";

test("status filter exposes 全部, 就绪, 已停止, 未就绪 with live counts", () => {
  const options = buildStatusFilterOptions([
    { label: "已就绪" },
    { label: "服务已关闭" },
    { label: "已关机" },
    { label: "待就绪" },
    { label: "发布中" },
    { label: "同步失败" },
  ]);
  assert.deepEqual(
    options.map(({ value, label, description }) => ({ value, label, description })),
    [
      { value: "all", label: "全部", description: "6" },
      { value: "ready", label: "就绪", description: "1" },
      { value: "stopped", label: "已停止", description: "2" },
      { value: "notReady", label: "未就绪", description: "3" },
    ],
  );
  assert.equal(FLEET_STATUS_FILTER_BUCKETS.length, 3);
});

test("showcase status filter exposes only 就绪, 已停止, 未就绪 without 全部 and defaults to ready", () => {
  const options = buildShowcaseStatusFilterOptions([
    { label: "已就绪" },
    { label: "服务已关闭" },
    { label: "发布中" },
  ]);
  assert.deepEqual(
    options.map(({ value, label, description }) => ({ value, label, description })),
    [
      { value: "ready", label: "就绪", description: "1" },
      { value: "stopped", label: "已停止", description: "1" },
      { value: "notReady", label: "未就绪", description: "1" },
    ],
  );
  assert.equal(DEFAULT_SHOWCASE_STATUS_FILTER, "ready");
  assert.equal(normalizeShowcaseStatusFilter(undefined), "ready");
  assert.equal(normalizeShowcaseStatusFilter("all"), "ready");
  assert.equal(normalizeShowcaseStatusFilter("全部"), "ready");
  assert.equal(normalizeShowcaseStatusFilter("stopped"), "stopped");
  assert.equal(normalizeShowcaseStatusFilter("notReady"), "notReady");
});

test("status filter defaults to all and migrates legacy values", () => {
  assert.equal(DEFAULT_FLEET_STATUS_FILTER, "all");
  assert.equal(normalizeStatusFilter(undefined), "all");
  assert.equal(normalizeStatusFilter(""), "all");
  assert.equal(normalizeStatusFilter([]), "all");
  assert.equal(normalizeStatusFilter("all"), "all");
  assert.equal(normalizeStatusFilter("全部"), "all");
  assert.equal(normalizeStatusFilter("ready"), "ready");
  assert.equal(normalizeStatusFilter("stopped"), "stopped");
  assert.equal(normalizeStatusFilter("notReady"), "notReady");
  assert.equal(normalizeStatusFilter("progress"), "notReady");
  assert.equal(normalizeStatusFilter("error"), "notReady");
  assert.equal(normalizeStatusFilter(["服务已关闭"]), "stopped");
  assert.equal(normalizeStatusFilter(["发布中"]), "notReady");
  assert.equal(normalizeStatusFilter(["已就绪"]), "ready");
});

test("classifyFleetStatus and matchesStatusFilter handle all and the 3 buckets", () => {
  assert.equal(classifyFleetStatus("已就绪"), "ready");
  assert.equal(classifyFleetStatus("服务已关闭"), "stopped");
  assert.equal(classifyFleetStatus("已关机"), "stopped");
  for (const label of ["已就绪", "服务已关闭", "待就绪", "发布中", "同步失败"]) {
    assert.equal(matchesStatusFilter(label, "all"), true, label);
  }
  for (const label of ["待就绪", "发布中", "开机中", "部分就绪", "关机中", "服务关闭中", "删除中", "同步失败", "流量异常", "开机受阻", "关机受阻", "删除受阻"]) {
    assert.equal(classifyFleetStatus(label), "notReady", label);
    assert.equal(matchesStatusFilter(label, "notReady"), true, label);
    assert.equal(matchesStatusFilter(label, "ready"), false, label);
    assert.equal(matchesStatusFilter(label, "stopped"), false, label);
  }
});

test("post-creation filter keeps newly created services visible", () => {
  assert.equal(statusFilterAfterCreate("all"), "all");
  assert.equal(statusFilterAfterCreate("ready"), "all");
  assert.equal(statusFilterAfterCreate("stopped"), "all");
  assert.equal(statusFilterAfterCreate("notReady"), "notReady");
  assert.equal(matchesStatusFilter("发布中", statusFilterAfterCreate("ready")), true);
  assert.equal(matchesStatusFilter("待就绪", statusFilterAfterCreate("stopped")), true);
});
