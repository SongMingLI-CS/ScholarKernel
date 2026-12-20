import { create } from "zustand"

type Selection = {
  projects: Record<string, string | undefined>
  names: Record<string, string>
  select: (conversation: string | null, project?: string, title?: string) => void
  transferNew: (conversation: string, project?: string) => void
  clear: () => void
}

export const useLibrary = create<Selection>(set => ({
  projects: {}, names: {},
  select: (conversation, project, title) => set(s => ({
    projects: { ...s.projects, [conversation ?? ""]: project },
    names: project && title ? { ...s.names, [project]: title } : s.names,
  })),
  transferNew: (conversation, project) => set(s => ({
    projects: { ...s.projects, [conversation]: project, ...(s.projects[""] === project ? { "": undefined } : {}) },
  })),
  clear: () => set({ projects: {}, names: {} }),
}))
