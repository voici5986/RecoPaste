export type SavedClipFormat = "plainText" | "markdown" | "code";

export type SavedClipUseAction = "copy" | "paste";

export interface SavedClip {
  id: string;
  name: string;
  content: string;
  format: SavedClipFormat;
  language: string | null;
  isSensitive: boolean;
  createdAt: string;
  updatedAt: string;
  templateVariables: string[];
}

export interface SavedClipInput {
  name: string;
  content: string;
  format: SavedClipFormat;
  language?: string;
}

export interface UseSavedClipInput {
  id: string;
  action: SavedClipUseAction;
  values: Record<string, string>;
}
