import type { ConsoleAuthState, Me } from "@modelsphere/plugin-sdk";

let user: Pick<Me, "name" | "permissions"> | null = null;
export function setTestAuth(value: typeof user): void { user = value; }
export function useAuth(): ConsoleAuthState {
  return {
    me: user ? { groups: [], isAdmin: false, requirePasswordReset: false, ...user } : null,
    loading: false,
    login: async () => undefined,
    logout: () => undefined,
  };
}
