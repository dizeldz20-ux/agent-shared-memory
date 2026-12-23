import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Runner } from '../platform/process-runner.js';
import type { RefreshLog } from '../refresh/refresh.types.js';

export interface InstallOptions {
  /** The ASM checkout: tools/configure_agent_integrations.py lives there. */
  readonly repo: string;
  readonly runtime: string;
  /** Where the client configs live: the user's home unless ASM_CONFIG_HOME says otherwise. */
  readonly configHome: string;
  readonly skipRefresh: boolean;
  readonly skipClientCli: boolean;
  readonly env: NodeJS.ProcessEnv;
  /** A uv Python request written to `.python-version` in the checkout and the runtime; see pythonRequestFor. */
  readonly pythonRequest?: string;
}

/**
 * The Python ASM must run on, when uv's own pick will not install it. On Windows on ARM uv picks
 * ARM64 Python, and cryptography (mcp needs it through pyjwt[crypto]) has no win_arm64 wheel, so
 * the install stops on a missing C++ compiler. x64 Python runs there under emulation and has wheels.
 */
export function pythonRequestFor(platform: NodeJS.Platform, arch: string, env: NodeJS.ProcessEnv): string | undefined {
  // Not os.machine(): it says "unknown" under ARM64 Node and x86_64 under emulated x64 Node.
  // PROCESSOR_IDENTIFIER names the real CPU under both (measured in a Windows 11 ARM64 VM).
  const armCpu = arch === 'arm64' || /^ARM/i.test(env.PROCESSOR_IDENTIFIER ?? '');
  return platform === 'win32' && armCpu ? 'cpython-3.12-windows-x86_64-none' : undefined;
}

/** An install step failed; `exitCode` is the failing tool's, as the shell installer exited. */
export class InstallError extends Error {
  constructor(message: string, readonly exitCode = 1, options?: ErrorOptions) {
    super(message, options);
    this.name = 'InstallError';
  }
}

/** Configures every local coding agent to use the one ASM runtime, the same way on every platform. */
export class Installer {
  constructor(
    private readonly runner: Runner,
    private readonly log: RefreshLog,
    private readonly refresh: () => Promise<void>,
    private readonly which: (name: string) => string | undefined,
  ) {}

  async run(options: InstallOptions): Promise<void> {
    const uv = this.which('uv');
    if (uv === undefined) throw new InstallError('uv is required. Install it from https://docs.astral.sh/uv/ and run this installer again.');
    await mkdir(options.runtime, { recursive: true });
    // Before the refresh: its first `uv run` creates the checkout's environment.
    if (options.pythonRequest) for (const dir of [options.repo, options.runtime]) await this.pinPython(dir, options.pythonRequest);
    if (!options.skipRefresh) await this.refresh();
    const configure = [join(options.repo, 'tools', 'configure_agent_integrations.py'), '--home', options.configHome, '--runtime', options.runtime, '--uv', uv];
    if (existsSync(join(options.configHome, '.kimi'))) configure.push('--include-legacy-kimi');
    await this.must('uv', ['run', '--no-project', 'python', ...configure], options);
    if (!options.skipClientCli) await this.registerClients(options, uv);
    this.log.info('ASM is configured for Claude Code, Codex, Gemini CLI, Cursor, Kimi Code, Grok Build (when installed), and generic stdio MCP clients.');
    this.log.info('Restart open agent sessions. In clients with hook trust controls, review and trust the local ASM hooks once.');
  }

  // Both `mcp add` commands are upserts: a failed command never removes a working registration.
  // Claude's user MCP registry is merged atomically by the configurator instead of its CLI.
  private async registerClients(options: InstallOptions, uv: string): Promise<void> {
    const server = ['--', uv, 'run', '--directory', options.runtime, 'python', 'mcp_server.py'];
    if (this.which('codex') !== undefined) await this.must('codex', ['mcp', 'add', 'asm', ...server], options);
    if (this.which('grok') !== undefined) await this.must('grok', ['mcp', 'add', '--scope', 'user', 'asm', ...server], options);
  }

  // uv reads `.python-version` on every run, so the pin also holds for the MCP server each client
  // starts and for later refreshes, which never see the installer's environment.
  private async pinPython(dir: string, request: string): Promise<void> {
    const file = join(dir, '.python-version');
    if (!existsSync(file)) return void await writeFile(file, `${request}\n`);
    const current = (await readFile(file, 'utf8')).trim();
    if (current !== request) this.log.warn(`${file} asks for ${current}; kept. On this machine ASM needs ${request}, or the install may stop on a missing C++ compiler.`);
  }

  private async must(name: string, args: readonly string[], options: InstallOptions): Promise<void> {
    const result = await this.runner.run(name, args, { cwd: options.repo, env: options.env, onOutput: (text) => this.log.output(text) });
    if (result.code !== 0) throw new InstallError(`${name} ${args.slice(0, 3).join(' ')} failed (exit ${result.code}): ${result.output.slice(-600)}`, result.code ?? 1);
  }
}
