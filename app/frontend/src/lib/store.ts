import { create } from 'zustand';
import type { FileMap } from './gitws';
import type { PreviewTag } from './preview';

export interface PreviewState {
  tag: PreviewTag;
  files: FileMap;
  label: string;
  source: 'run' | 'view';
  editableProjectId?: string;
  storageNamespace?: string;
}

export interface LiveStream {
  runId: string;
  agent: string;
  stage: string;
  text: string;
  reasoning: string;
}

export type RightTab = 'preview' | 'code' | 'git' | 'diff' | 'stream';

interface UIState {
  projectId: string | null;
  writable: boolean;
  preview: PreviewState | null;
  rightTab: RightTab;
  stream: LiveStream | null;
  ideationText: string;
  ideating: boolean;
  viewFiles: FileMap;
  viewLabel: string;
  selectedFile: string | null;
  gitTick: number;
  diffPair: { from: string; to: string } | null;
  setProject: (id: string | null) => void;
  setWritable: (w: boolean) => void;
  showPreview: (p: PreviewState) => void;
  clearPreview: () => void;
  setRightTab: (t: RightTab) => void;
  streamStart: (s: Omit<LiveStream, 'text' | 'reasoning'>) => void;
  streamAppend: (delta: string) => void;
  reasoningAppend: (delta: string) => void;
  streamEnd: () => void;
  setIdeation: (text: string, on: boolean) => void;
  setView: (files: FileMap, label: string) => void;
  selectFile: (p: string | null) => void;
  bumpGit: () => void;
  setDiffPair: (p: { from: string; to: string } | null) => void;
}

export const useUI = create<UIState>((set) => ({
  projectId: null,
  writable: true,
  preview: null,
  rightTab: 'preview',
  stream: null,
  ideationText: '',
  ideating: false,
  viewFiles: {},
  viewLabel: '',
  selectedFile: null,
  gitTick: 0,
  diffPair: null,
  setProject: (id) => set({ projectId: id, preview: null, viewFiles: {}, viewLabel: '', selectedFile: null, stream: null, diffPair: null }),
  setWritable: (w) => set({ writable: w }),
  showPreview: (p) => set({ preview: p, viewFiles: p.files, viewLabel: p.label }),
  clearPreview: () => set({ preview: null, viewFiles: {}, viewLabel: '', selectedFile: null }),
  setRightTab: (t) => set({ rightTab: t }),
  streamStart: (s) => set({ stream: { ...s, text: '', reasoning: '' } }),
  streamAppend: (d) => set((st) => (st.stream ? { stream: { ...st.stream, text: st.stream.text + d } } : {})),
  reasoningAppend: (d) => set((st) => (st.stream ? { stream: { ...st.stream, reasoning: st.stream.reasoning + d } } : {})),
  streamEnd: () => set({ stream: null }),
  setIdeation: (text, on) => set({ ideationText: text, ideating: on }),
  setView: (files, label) => set({ viewFiles: files, viewLabel: label }),
  selectFile: (p) => set({ selectedFile: p }),
  bumpGit: () => set((s) => ({ gitTick: s.gitTick + 1 })),
  setDiffPair: (p) => set({ diffPair: p }),
}));
