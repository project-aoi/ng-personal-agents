import {
  RUNNER_IDS,
  type RunnerId,
  type RunnerInfoDto,
} from '../../shared/protocol.js';
import type {
  AgentRunner,
  RunnerRegistryLike,
  RunnerRuntimeOptions,
} from './types.js';
import { ClaudeCliRunner } from './claude.js';
import { CodexRunner } from './codex.js';
import { AgyCliRunner } from './agy.js';
import { TraexRunner } from './traex.js';

interface DisposableRunner extends AgentRunner {
  disposeAll(): Promise<void>;
}

export class RunnerRegistry implements RunnerRegistryLike {
  private readonly runners: Record<RunnerId, DisposableRunner>;

  constructor(options: RunnerRuntimeOptions) {
    this.runners = {
      claude: new ClaudeCliRunner(options),
      codex: new CodexRunner(options),
      agy: new AgyCliRunner(options),
      traex: new TraexRunner(options),
    };
  }

  get(id: RunnerId): AgentRunner {
    const runner = this.runners[id];
    if (!runner) {
      throw new Error(`Unsupported runner: ${String(id)}`);
    }
    return runner;
  }

  private async toInfo(
    runner: AgentRunner,
    opts?: { force?: boolean },
  ): Promise<RunnerInfoDto> {
    const [health, models] = await Promise.all([
      runner.checkHealth(opts),
      runner.listModels(opts),
    ]);
    return {
      id: runner.id,
      label: runner.label,
      capabilities: runner.capabilities,
      health,
      models,
    };
  }

  async listAll(opts?: { force?: boolean }): Promise<RunnerInfoDto[]> {
    return Promise.all(
      RUNNER_IDS.map((id) => this.toInfo(this.runners[id], opts)),
    );
  }

  async refresh(id: RunnerId): Promise<RunnerInfoDto> {
    return this.toInfo(this.get(id), { force: true });
  }

  async disposeAll(): Promise<void> {
    await Promise.allSettled(
      RUNNER_IDS.map((id) => this.runners[id].disposeAll()),
    );
  }
}

export function createRunnerRegistry(
  options: RunnerRuntimeOptions,
): RunnerRegistryLike {
  return new RunnerRegistry(options);
}
