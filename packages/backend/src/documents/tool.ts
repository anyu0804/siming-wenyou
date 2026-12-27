import { constants } from "node:fs";
import { access } from "node:fs/promises";
import type { DefaultResourceLoader, SettingsManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createReadToolDefinition, defineTool } from "@earendil-works/pi-coding-agent";
import { isDocument, readDocument } from "./read";

// Register under "read" so normal tool selection, permission prompts and path resolution still apply.
// Keep the SDK's image resizing, line selection, truncation notices and structured result format.
export function makeDocumentReader(
	cwd: string,
	settings: Pick<SettingsManager, "getImageAutoResize">,
	loader: Pick<DefaultResourceLoader, "getExtensions">,
): ToolDefinition | undefined {
	if (loader.getExtensions().extensions.some((ext) => ext.tools.has("read"))) return;
	const base = createReadToolDefinition(cwd, { autoResizeImages: settings.getImageAutoResize() });
	const tool: typeof base = {
		...base,
		defaultActive: false,
		description:
			base.description +
			" Also reads DOCX, XLSX, PPTX and text-layer PDFs directly. Pass their original path. Offsets refer to extracted lines. Scanned images need OCR.",
		promptSnippet: "Read text, images, Word (.docx), Excel (.xlsx), PowerPoint (.pptx) and PDF files",
		async execute(id, args, signal, update, ctx) {
			if (!isDocument(args.path)) return base.execute(id, args, signal, update, ctx);
			const reader = createReadToolDefinition(cwd, {
				operations: {
					access: (path) => access(path, constants.R_OK),
					readFile: async (path) => Buffer.from(await readDocument(path, signal), "utf8"),
				},
			});
			return reader.execute(id, args, signal, update, ctx);
		},
	};
	return defineTool(tool);
}
