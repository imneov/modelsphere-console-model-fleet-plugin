import { lazy, Suspense, type ReactNode } from "react";
import { Activity, Cpu, Library, Server, SlidersHorizontal } from "lucide-react";
import "./i18n";
import { LoadingBlock } from "@modelsphere/ui";
import type { Fleet, FleetApi } from "../api";
import { SwissScope } from "@inferences/components/SwissScope";
import { InferencesOverview } from "@inferences/Dashboard";

const InferenceList = lazy(() => import("@inferences/InferenceList").then((m) => ({ default: m.InferenceList })));
const CatalogPage = lazy(() => import("@inferences/CatalogPage").then((m) => ({ default: m.CatalogPage })));
const ModelPage = lazy(() => import("@inferences/ModelPage").then((m) => ({ default: m.ModelPage })));
const NodesPage = lazy(() => import("@inferences/NodesPage").then((m) => ({ default: m.NodesPage })));
const GpusPage = lazy(() => import("@inferences/GpusPage").then((m) => ({ default: m.GpusPage })));
const RunsPage = lazy(() => import("@inferences/RunsPage").then((m) => ({ default: m.RunsPage })));
const SiteProfilePage = lazy(() => import("@inferences/SiteProfilePage").then((m) => ({ default: m.SiteProfilePage })));
const SetupPage = lazy(() => import("@inferences/SetupPage").then((m) => ({ default: m.SetupPage })));
const InferenceDetail = lazy(() => import("@inferences/InferenceDetail").then((m) => ({ default: m.InferenceDetail })));

const page = (node: ReactNode) => (
  <SwissScope>{node}</SwissScope>
);

export const inferencesPages = [
    { path: ":release/details", element: page(<InferenceDetail />), permission: "swiss.view" },
    { path: "catalog", element: page(<CatalogPage />), permission: "swiss.view", menu: { label: "模型库", icon: Library }, topbar: { label: "模型广场" } },
    { path: "catalog/:name", element: page(<ModelPage />), permission: "swiss.view" },
    { path: "nodes", element: page(<NodesPage />), permission: "swiss.view", menu: { label: "节点", icon: Server } },
    { path: "gpus", element: page(<GpusPage />), permission: "swiss.view", menu: { label: "算力卡", icon: Cpu } },
    { path: "runs", element: page(<RunsPage />), permission: "swiss.view", menu: { label: "操作记录", icon: Activity } },
    { path: "site-profile", element: page(<SiteProfilePage />), permission: "swiss.view", menu: { label: "站点配置", icon: SlidersHorizontal } },
    { path: "setup", element: page(<SetupPage />), permission: "swiss.view" },
];

export { InferencesOverview };

export function EmbeddedInferenceList({ fleets, membershipApi, onRefreshMembership }: { fleets?: Fleet[]; membershipApi?: FleetApi; onRefreshMembership?: () => void }) {
  return <SwissScope><Suspense fallback={<LoadingBlock />}><InferenceList embedded fleets={fleets} membershipApi={membershipApi} onRefreshMembership={onRefreshMembership} /></Suspense></SwissScope>;
}
