import type { Fleet, FleetApi } from "./api";
import { loadMemberServices } from "./memberServices";

export interface InferenceFleetMembership {
  fleet: Fleet;
  member: string;
  tier?: number;
}

export interface InferenceFleetMemberships {
  byRelease: Map<string, InferenceFleetMembership[]>;
  complete: boolean;
}

// A creation record identifies an exact release; legacy members require the
// ModelRoute resolution shared with Fleet details, never a model/name guess.
export async function loadInferenceFleetMemberships(fleets: Fleet[], api: FleetApi | undefined, signal: AbortSignal): Promise<InferenceFleetMemberships> {
  const result = creationMemberships(fleets);
  await Promise.all(fleets.map(async (fleet) => {
    const recorded = new Set(fleet.creation?.request.members.map(({ name }) => name));
    if (fleet.spec.members.every(({ name }) => recorded.has(name))) return;
    if (!api) return;
    const services = await loadMemberServices(api, fleet, signal, { includeStatus: false });
    for (const { name } of fleet.spec.members) {
      if (recorded.has(name)) continue;
      const service = services.get(name);
      if (service) addMembership(result, fleet, name, service.namespace, service.release);
    }
  }));
  result.complete = fleets.every((fleet) => fleet.spec.members.every(({ name }) =>
    [...result.byRelease.values()].some((members) => members.some((member) => member.fleet === fleet && member.member === name)),
  ));
  return result;
}

export function creationMemberships(fleets: Fleet[]): InferenceFleetMemberships {
  const result: InferenceFleetMemberships = { byRelease: new Map(), complete: true };
  for (const fleet of fleets) {
    const records = new Map(fleet.creation?.request.members.map((member) => [member.name, member]));
    for (const { name } of fleet.spec.members) {
      const record = records.get(name);
      if (record) addMembership(result, fleet, name, record.namespace, record.release);
      else result.complete = false;
    }
  }
  return result;
}

function addMembership(result: InferenceFleetMemberships, fleet: Fleet, member: string, namespace: string, release: string) {
  const key = `${namespace}/${release}`;
  const memberships = result.byRelease.get(key) ?? [];
  memberships.push({ fleet, member, tier: fleet.status?.members?.find(({ name }) => name === member)?.tier });
  result.byRelease.set(key, memberships);
}
