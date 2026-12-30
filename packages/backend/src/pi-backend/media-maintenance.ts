import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { SessionMediaJob } from "@percho/shared";
import type { ChannelSubscriptionRegistry } from "../channel-subscriptions";
import type { SessionFileOperations } from "../session/file-operations";
import { maintenancePaths } from "../session/maintenance-paths";
import { SessionMediaMaintenanceJobs } from "../session/media-maintenance-jobs";
import { SessionMediaTransactions } from "../session/media-maintenance-transactions";
import type { SessionMediaStore } from "../session/media-store";
import type { SessionRegistry } from "../session/registry";
import type { SubagentRunHandle } from "../tools/subagent/runner";
import type { PiBackendOptions } from "./options";

interface MediaMaintenanceDeps {
	readonly options: PiBackendOptions;
	readonly media: SessionMediaStore;
	readonly fileOperations: SessionFileOperations;
	readonly registry: SessionRegistry;
	readonly runningSubagents: Map<string, SubagentRunHandle>;
	readonly channelSubs: ChannelSubscriptionRegistry;
	assertRunning(): void;
	getSessionMediaJob(jobId: string): Promise<SessionMediaJob>;
}

export class MediaMaintenance {
	constructor(private readonly deps: MediaMaintenanceDeps) {}

	private mediaTransactions?: SessionMediaTransactions;
	private maintenancePolicy() {
		if (!this.deps.options.localSessionPaths && !this.deps.options.maintenanceSessionRoot)
			throw new Error("Maintenance requires configured session paths");
		return maintenancePaths(
			this.deps.options.maintenanceSessionRoot ?? getAgentDir(),
			this.deps.options.localSessionPaths,
		);
	}
	transactionService(): SessionMediaTransactions {
		this.deps.assertRunning();
		const paths = this.maintenancePolicy();
		if (!this.mediaTransactions)
			this.mediaTransactions = new SessionMediaTransactions({
				root: join(this.deps.options.maintenanceSessionRoot ?? getAgentDir(), "session-maintenance"),
				media: this.deps.media,
				resolveFile: (file) => paths.resolveFile(file, true),
				exclusive: (file, work) => this.deps.fileOperations.run([file], "media-transaction", work),
				assertIdle: (file, owner) => {
					const key = this.deps.fileOperations.key(file);
					if (
						this.deps.registry
							.list()
							.some(
								(entry) =>
									entry.session.sessionId === owner ||
									(entry.session.sessionFile &&
										this.deps.fileOperations.key(entry.session.sessionFile) === key),
							)
					)
						throw new Error("Close the session and all read-only views before maintenance");
					for (const [id, run] of this.deps.runningSubagents) {
						const source = run.getSource?.()?.sessionFile;
						if (id === owner || (source && this.deps.fileOperations.key(source) === key))
							throw new Error("Running subagent source cannot be maintained");
					}
					if (owner && this.deps.channelSubs.snapshot(owner).topics.length)
						throw new Error("Channel-resident session cannot be maintained");
				},
			});
		return this.mediaTransactions;
	}
	mediaMaintenance?: SessionMediaMaintenanceJobs;
	private maintenanceJobs(): SessionMediaMaintenanceJobs {
		this.deps.assertRunning();
		const paths = this.maintenancePolicy();
		if (!this.mediaMaintenance)
			this.mediaMaintenance = new SessionMediaMaintenanceJobs({
				resolveFile: (file) => paths.resolveFile(file, true),
				read: (file, work) => this.deps.fileOperations.run([file], "media-preview", work),
			});
		return this.mediaMaintenance;
	}
	startSessionMediaPreview(sessionFile: string) {
		return this.maintenanceJobs().startPreview(sessionFile);
	}
	async getSessionMediaJob(jobId: string): Promise<SessionMediaJob> {
		const job = this.maintenanceJobs().find(jobId);
		if (job?.kind === "preview") return job;
		const record = job?.requestId
			? await this.transactionService().get(job.requestId)
			: await this.transactionService().byJobId(jobId);
		if (!record) throw new Error("Maintenance job is unavailable");
		if (job) return { ...job, transaction: record };
		return {
			jobId: record.operationId,
			requestId: record.requestId,
			kind: record.kind,
			sessionFile: record.sessionFile,
			status: record.phase === "complete" ? "completed" : record.phase === "aborted" ? "cancelled" : "failed",
			transaction: record,
			createdAt: record.createdAt,
			updatedAt: record.updatedAt,
			processedBytes: 0,
			totalBytes: record.preview?.fileBytes ?? 0,
			...(record.phase !== "complete" && record.phase !== "aborted"
				? { error: "Interrupted maintenance requires explicit recovery" }
				: {}),
		};
	}
	async cancelSessionMediaJob(jobId: string) {
		const job = this.maintenanceJobs().find(jobId);
		if (job) {
			const cancelled = this.maintenanceJobs().cancel(jobId);
			if (cancelled.status === "cancelled" && cancelled.requestId)
				await this.transactionService().cancelUnstarted(cancelled.requestId);
		} else {
			const record = await this.transactionService().byJobId(jobId);
			if (!record) throw new Error("Maintenance job is unavailable");
			await this.transactionService().cancelUnstarted(record.requestId);
		}
		return this.deps.getSessionMediaJob(jobId);
	}
	getSessionMediaTransaction(requestId: string) {
		return this.transactionService().get(requestId);
	}
	getSessionMediaMaintenance(sessionFile: string) {
		return this.transactionService().forFile(this.maintenancePolicy().resolveFile(sessionFile, true));
	}
	async startSessionMediaCompaction(input: {
		requestId: string;
		sessionFile: string;
		expectedHash: string;
		confirmed: boolean;
	}) {
		const service = this.transactionService();
		const known = await service.get(input.requestId);
		if (!known) this.maintenanceJobs().assertCapacity();
		const record = await service.create(input);
		return this.maintenanceJobs().enqueue(record, (options) => service.execute(record.requestId, options));
	}
	async startSessionMediaRestore(requestId: string, compactionRequestId: string, confirmed: boolean) {
		const service = this.transactionService(),
			original = await service.get(compactionRequestId);
		if (!original?.outputHash) throw new Error("Completed compaction is unavailable");
		return this.startRestoreRecord({
			requestId,
			sessionFile: original.sessionFile,
			expectedHash: original.outputHash,
			confirmed,
			restoreFrom: compactionRequestId,
		});
	}
	private async startRestoreRecord(input: {
		requestId: string;
		sessionFile: string;
		expectedHash: string;
		confirmed: boolean;
		restoreFrom: string;
	}) {
		const service = this.transactionService();
		if (!(await service.get(input.requestId))) this.maintenanceJobs().assertCapacity();
		const record = await service.create(input);
		return this.maintenanceJobs().enqueue(record, (options) => service.execute(record.requestId, options));
	}
	async resumeSessionMediaJob(requestId: string, confirmed: boolean) {
		if (!confirmed) throw new Error("Explicit recovery confirmation required");
		const service = this.transactionService(),
			record = await service.get(requestId);
		if (!record) throw new Error("Maintenance job is unavailable");
		return this.maintenanceJobs().enqueue(record, (options) => service.execute(record.requestId, options));
	}
	async abandonSessionMediaJob(requestId: string, confirmed: boolean) {
		if (!confirmed) throw new Error("Explicit recovery confirmation required");
		const service = this.transactionService(),
			record = await service.get(requestId);
		if (!record) throw new Error("Maintenance job is unavailable");
		return this.maintenanceJobs().enqueue(record, (options) => service.abandon(record.requestId, options));
	}
}
