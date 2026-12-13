import { create } from "zustand"

export const useLibrary = create<{ projectId?: string }>(() => ({}))
