import { create } from "zustand";

export interface LocalFileEntry {
  refPath: string;
  file: File;
  name: string;
  size: number;
  lastModified: number;
}

interface LocalFileState {
  entries: Record<string, LocalFileEntry>;
  registerFile: (file: File) => string;
  getFile: (refPathOrName: string) => File | null;
  removeFile: (refPath: string) => void;
  clearFiles: () => void;
}

export const LOCAL_FILE_SCHEME = "local-file://";

export function isBrowserLocalFileRef(value?: string | null): boolean {
  return Boolean(value && value.startsWith(LOCAL_FILE_SCHEME));
}

export const useLocalFileStore = create<LocalFileState>((set, get) => ({
  entries: {},

  registerFile: (file: File) => {
    const refPath = `${LOCAL_FILE_SCHEME}${file.name}`;
    set((state) => ({
      entries: {
        ...state.entries,
        [refPath]: {
          refPath,
          file,
          name: file.name,
          size: file.size,
          lastModified: file.lastModified,
        },
      },
    }));
    return refPath;
  },

  getFile: (refPathOrName: string) => {
    if (!refPathOrName) return null;
    const { entries } = get();
    if (entries[refPathOrName]?.file) {
      return entries[refPathOrName].file;
    }
    const normalizedRef = refPathOrName.startsWith(LOCAL_FILE_SCHEME)
      ? refPathOrName
      : `${LOCAL_FILE_SCHEME}${refPathOrName.split("/").pop() || refPathOrName}`;
    if (entries[normalizedRef]?.file) {
      return entries[normalizedRef].file;
    }
    const baseName = refPathOrName.split("/").pop()?.toLowerCase();
    if (baseName) {
      const match = Object.values(entries).find(
        (e) => e.name.toLowerCase() === baseName
      );
      if (match?.file) return match.file;
    }
    return null;
  },

  removeFile: (refPath: string) => {
    set((state) => {
      const next = { ...state.entries };
      delete next[refPath];
      return { entries: next };
    });
  },

  clearFiles: () => set({ entries: {} }),
}));
