import { createContext, useContext, useMemo, useRef, useState, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from "react";
import { Badge } from "@modelsphere/ui";
import type { Fleet } from "./api";

type Highlight = { fleet: string; model: string; member?: string };
const HardwareContext = createContext<{
  active: Highlight | null;
  setActive: Dispatch<SetStateAction<Highlight | null>>;
  scrollingFromTag: RefObject<boolean>;
} | null>(null);

export function hardwareFleetKey(fleet: Fleet) {
  return `${fleet.metadata.namespace}/${fleet.metadata.name}`;
}

export function FleetHardwareProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<Highlight | null>(null);
  const scrollingFromTag = useRef(false);
  const value = useMemo(() => ({ active, setActive, scrollingFromTag }), [active]);
  return <HardwareContext.Provider value={value}>{children}</HardwareContext.Provider>;
}

export function useFleetHardware() {
  return useContext(HardwareContext)!;
}

export function HardwareTag({ fleet, model, cards, interactive = false }: { fleet: Fleet; model: string; cards?: number; interactive?: boolean }) {
  const { active, setActive, scrollingFromTag } = useFleetHardware();
  const key = hardwareFleetKey(fleet);
  const highlighted = active?.fleet === key && active.model === model;
  const activate = () => setActive((current) => current?.fleet === key && current.model === model && !current.member ? current : { fleet: key, model });
  const clear = () => setActive((current) => current?.fleet === key && current.model === model && !current.member ? null : current);
  return <Badge variant="outline" data-highlighted={highlighted || undefined}
    className="fleet:h-auto fleet:min-w-0 fleet:max-w-full fleet:shrink fleet:whitespace-normal fleet:text-left fleet:[overflow-wrap:anywhere] fleet:data-[highlighted]:border-primary/50 fleet:data-[highlighted]:bg-primary/10 fleet:data-[highlighted]:text-primary"
    tabIndex={interactive ? 0 : undefined}
    onMouseEnter={interactive ? () => { if (!scrollingFromTag.current) activate(); } : undefined}
    onMouseMove={interactive ? (event) => { if (event.movementX || event.movementY) { scrollingFromTag.current = false; activate(); } } : undefined}
    onMouseLeave={interactive ? () => { if (!scrollingFromTag.current) clear(); } : undefined}
    onFocus={interactive ? () => { scrollingFromTag.current = false; activate(); } : undefined}
    onBlur={interactive ? clear : undefined}>
    <span className={cards === undefined ? undefined : "fleet:text-[10px]"}>{model}</span>
    {cards !== undefined && <span className="fleet:shrink-0 fleet:whitespace-nowrap">× <strong className="fleet:font-semibold fleet:tabular-nums">{cards}</strong></span>}
  </Badge>;
}
