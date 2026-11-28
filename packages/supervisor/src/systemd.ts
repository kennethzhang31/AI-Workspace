import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export class SupervisorError extends Error {
  constructor() {
    super('Supervisor operation unavailable');
    this.name = 'SupervisorError';
  }
}

export function ownedUnitName(runId: string, incarnationId: string): string {
  if (!uuid.test(runId) || !uuid.test(incarnationId)) throw new SupervisorError();
  return `ai-workspace-runner-${runId}-${incarnationId}.service`;
}

export interface UnitSpec {
  runId: string;
  incarnationId: string;
  unitName: string;
  directory: string;
}

export interface UnitState {
  invocationId: string;
  active: boolean;
}

export interface UnitManager {
  start(spec: UnitSpec): Promise<void>;
  inspect(spec: UnitSpec): Promise<UnitState | null>;
}

export interface SystemdOptions {
  node: string;
  loader: string;
  entry: string;
  execute?: (command: string, args: string[]) => Promise<string>;
}

// systemctl renders ExecStart as text; reject ambiguous configured path characters.
export function simpleAbsolutePath(value: string): string {
  if (!isAbsolute(value) || !/^\/[A-Za-z0-9_./@+-]+$/.test(value)) throw new SupervisorError();
  return value;
}

export class SystemdUnits implements UnitManager {
  private readonly execute: (command: string, args: string[]) => Promise<string>;
  constructor(private readonly options: SystemdOptions) {
    for (const value of [options.node, options.loader, options.entry]) simpleAbsolutePath(value);
    this.execute =
      options.execute ??
      (async (command, args) => {
        try {
          const result = await execute(command, args, {
            timeout: 8000,
            killSignal: 'SIGKILL',
            maxBuffer: 32 * 1024,
            encoding: 'utf8',
          });
          return result.stdout;
        } catch (error) {
          const failure = error as { code?: unknown; stdout?: unknown; killed?: unknown };
          // systemctl may exit nonzero for an absent unit. Bus failures remain unknown.
          if (
            command === 'systemctl' &&
            typeof failure.code === 'number' &&
            failure.killed !== true &&
            typeof failure.stdout === 'string' &&
            Buffer.byteLength(failure.stdout) <= 32 * 1024 &&
            /(^|\n)LoadState=not-found(\n|$)/.test(failure.stdout)
          )
            return failure.stdout;
          throw new SupervisorError();
        }
      });
  }

  private validate(spec: UnitSpec): void {
    if (spec.unitName !== ownedUnitName(spec.runId, spec.incarnationId))
      throw new SupervisorError();
    simpleAbsolutePath(spec.directory);
  }

  private description(spec: UnitSpec) {
    return `AI Workspace runner ${spec.runId} ${spec.incarnationId}`;
  }

  async start(spec: UnitSpec): Promise<void> {
    this.validate(spec);
    try {
      await this.execute('systemd-run', [
        '--user',
        '--quiet',
        '--expand-environment=no',
        `--unit=${spec.unitName}`,
        `--description=${this.description(spec)}`,
        '--property=Type=exec',
        '--property=Restart=no',
        '--property=KillMode=control-group',
        '--property=TimeoutStopSec=5',
        '--property=StandardOutput=null',
        '--property=StandardError=null',
        '--property=UMask=0077',
        '--property=RemainAfterExit=no',
        `--setenv=PATH=${dirname(this.options.node)}:${join(homedir(), '.local/bin')}:/usr/local/bin:/usr/bin:/bin`,
        '--property=UnsetEnvironment=AI_WORKSPACE_SUPERVISOR_TOKEN AI_WORKSPACE_CHAT_API_KEY AI_WORKSPACE_RUNNER_TOKEN',
        '--',
        this.options.node,
        '--import',
        this.options.loader,
        this.options.entry,
        '--directory',
        spec.directory,
      ]);
    } catch {
      throw new SupervisorError();
    }
  }

  async inspect(spec: UnitSpec): Promise<UnitState | null> {
    this.validate(spec);
    let output: string;
    try {
      output = await this.execute('systemctl', [
        '--user',
        'show',
        spec.unitName,
        '--no-pager',
        '--property=Id,LoadState,Description,ExecStart,InvocationID,ActiveState,SubState,MainPID,Transient,Restart,KillMode',
      ]);
    } catch {
      // A bus/permission failure is unknown, never evidence that a runner died.
      throw new SupervisorError();
    }
    const fields = new Map<string, string>();
    for (const line of output.trim().split('\n')) {
      const split = line.indexOf('=');
      if (split < 1 || fields.has(line.slice(0, split))) throw new SupervisorError();
      fields.set(line.slice(0, split), line.slice(split + 1));
    }
    if (fields.get('LoadState') === 'not-found') {
      if (fields.get('Id') !== spec.unitName) throw new SupervisorError();
      return null;
    }
    const command = `${this.options.node} --import ${this.options.loader} ${this.options.entry} --directory ${spec.directory}`;
    const expected = `{ path=${this.options.node} ; argv[]=${command} ; ignore_errors=no ;`;
    const renderedCommand = fields.get('ExecStart') ?? '';
    if (
      fields.get('Id') !== spec.unitName ||
      fields.get('Description') !== this.description(spec) ||
      fields.get('Transient') !== 'yes' ||
      fields.get('Restart') !== 'no' ||
      fields.get('KillMode') !== 'control-group' ||
      !renderedCommand.startsWith(expected) ||
      renderedCommand.split('{').length !== 2 ||
      renderedCommand.split('}').length !== 2 ||
      !renderedCommand.endsWith('}') ||
      !/^[a-f0-9]{32}$/.test(fields.get('InvocationID') ?? '')
    )
      throw new SupervisorError();
    return {
      invocationId: fields.get('InvocationID') ?? '',
      active:
        fields.get('ActiveState') === 'active' &&
        fields.get('SubState') === 'running' &&
        /^[1-9][0-9]*$/.test(fields.get('MainPID') ?? ''),
    };
  }
}
