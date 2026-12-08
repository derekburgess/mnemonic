import { lstatSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const cache = path.resolve("data/models");

export function validateModelId(value: unknown): string {
  if (typeof value !== "string" || value.length > 192 || !/^[\w][\w.-]*(?:\/[\w][\w.-]*)?$/.test(value)
      || value.includes("..") || value.includes("--") || /[.-]($|\/)/.test(value)) {
    throw new Error("Enter a Hugging Face model ID, such as organization/model-name.");
  }
  return value;
}

export const repoPath = (model: string) => path.join(cache, `models--${validateModelId(model).replaceAll("/", "--")}`);

export function cachedModelFormat(model: string): "transformers" | "gguf" | undefined {
  try {
    const root = repoPath(model);
    if (!lstatSync(root).isDirectory()) return undefined;
    const marker = JSON.parse(readFileSync(path.join(root, ".mnemonic-ready.json"), "utf8"));
    if (marker.model !== model || !/^[a-f0-9]{40}$/.test(marker.revision) || !Array.isArray(marker.files) || !marker.files.length) return undefined;
    const format = marker.format ?? "transformers";
    if (format !== "transformers" && format !== "gguf") return undefined;
    if (format === "gguf" && (typeof marker.entrypoint !== "string" || !marker.entrypoint.toLowerCase().endsWith(".gguf")
        || !marker.files.some((file: { name: string }) => file.name === marker.entrypoint))) return undefined;
    const complete = marker.files.every((file: { name: string; size: number }) => {
      if (typeof file.name !== "string" || path.isAbsolute(file.name) || file.name.split(/[\\/]/).includes("..")) return false;
      return statSync(path.join(root, "snapshots", marker.revision, file.name)).size === file.size;
    });
    return complete ? format : undefined;
  } catch { return undefined; }
}

export const modelDownloaded = (model: string) => cachedModelFormat(model) !== undefined;
