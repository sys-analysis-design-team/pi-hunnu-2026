/**
 * /changes — 汇总本会话中被 edit / write 工具修改过的文件及增删行数。
 *
 * 实现方式：只读取当前会话分支的 entry 记录（sessionManager.getBranch()），
 * 从中过滤出成功的 edit / write 工具调用，按文件路径汇总，不调用任何外部命令、
 * 不读取工作区文件、不修改核心包。切到其他分支的历史改动不计入。
 *
 * 统计口径：
 * - write：content 的行数全部记为新增；
 * - edit：每个 edits[]（或旧式顶层 oldText/newText）的 newText 行数记为新增，
 *   oldText 行数记为删除；
 * - 执行失败（工具结果 isError）的调用不计入。
 */

import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface FileChange {
	path: string;
	added: number;
	removed: number;
	writes: number;
	edits: number;
}

interface ToolCallBlock {
	type: "toolCall";
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}

interface ContentBlock {
	type: string;
	[key: string]: unknown;
}

/** 统计文本占用的行数；空串记 0，末尾换行不额外算一行。 */
function countLines(text: string): number {
	if (text.length === 0) return 0;
	let lines = text.split("\n").length;
	if (text.endsWith("\n")) lines -= 1;
	return lines;
}

function isToolCallBlock(block: ContentBlock): block is ContentBlock & ToolCallBlock {
	return block.type === "toolCall";
}

export default function changesExtension(pi: ExtensionAPI) {
	pi.registerCommand("changes", {
		description: "汇总当前会话分支中被 edit/write 修改的文件及增删行数",
		handler: async (_args, ctx) => {
			const entries = ctx.sessionManager.getBranch();

			// 同一文件的不同写法（如 demo.txt 与 ./demo.txt）归并为同一个键；
			// 不同目录下的同名文件各自保留。显示时沿用第一次出现的写法。
			const pathKey = (path: string): string => {
				const absolute = resolve(ctx.cwd, path);
				return process.platform === "win32" ? absolute.toLowerCase() : absolute;
			};

			// 第一遍：收集执行失败的工具调用 id，这些调用不计入统计。
			const failedCallIds = new Set<string>();
			for (const entry of entries) {
				if (entry.type !== "message") continue;
				const message = entry.message as {
					role?: string;
					toolCallId?: string;
					isError?: boolean;
				};
				if (message.role === "toolResult" && message.isError && typeof message.toolCallId === "string") {
					failedCallIds.add(message.toolCallId);
				}
			}

			// 第二遍：按首次出现顺序汇总成功的 edit / write 调用。
			const changes = new Map<string, FileChange>();
			const getChange = (path: string): FileChange => {
				const key = pathKey(path);
				let change = changes.get(key);
				if (!change) {
					change = { path, added: 0, removed: 0, writes: 0, edits: 0 };
					changes.set(key, change);
				}
				return change;
			};

			for (const entry of entries) {
				if (entry.type !== "message") continue;
				const message = entry.message as {
					role?: string;
					content?: ContentBlock[];
				};
				if (message.role !== "assistant" || !Array.isArray(message.content)) continue;

				for (const block of message.content) {
					if (!isToolCallBlock(block)) continue;
					if (block.id && failedCallIds.has(block.id)) continue;
					const input = block.arguments ?? {};
					const filePath = typeof input.path === "string" ? input.path : undefined;
					if (!filePath) continue;

					if (block.name === "write" && typeof input.content === "string") {
						const change = getChange(filePath);
						change.added += countLines(input.content);
						change.writes += 1;
						continue;
					}

					if (block.name !== "edit") continue;
					const change = getChange(filePath);
					change.edits += 1;
					const edits = Array.isArray(input.edits) ? input.edits : [];
					if (edits.length > 0) {
						for (const edit of edits) {
							if (!edit || typeof edit !== "object") continue;
							const { oldText, newText } = edit as { oldText?: unknown; newText?: unknown };
							if (typeof newText === "string") change.added += countLines(newText);
							if (typeof oldText === "string") change.removed += countLines(oldText);
						}
					} else {
						// 旧式单次替换：顶层 oldText / newText。
						if (typeof input.newText === "string") change.added += countLines(input.newText);
						if (typeof input.oldText === "string") change.removed += countLines(input.oldText);
					}
				}
			}

			if (changes.size === 0) {
				ctx.ui.notify("本会话尚未修改文件", "info");
				return;
			}

			const lines: string[] = [`本会话文件改动（共 ${changes.size} 个文件）：`];
			for (const change of changes.values()) {
				const ops: string[] = [];
				if (change.writes > 0) ops.push(`write×${change.writes}`);
				if (change.edits > 0) ops.push(`edit×${change.edits}`);
				lines.push(`  ${change.path}  +${change.added} -${change.removed}  （${ops.join("，")}）`);
			}
			lines.push("统计口径：write 的 content 全部记为新增；edit 的 newText / oldText 分别记为新增 / 删除。");
			lines.push("统计范围：当前会话分支（切走的其他分支不计入）；同一文件的不同路径写法已合并。");
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
