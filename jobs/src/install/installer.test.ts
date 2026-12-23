import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProcessRunner, type RunOptions, type RunResult, type Runner } from '../platform/process-runner.js';
import { MemoryLog } from '../refresh/refresh.testkit.js';
import { InstallError, Installer, pythonRequestFor, type InstallOptions } from './installer.js';

const REPO = resolve(import.meta.dirname, '..', '..', '..');

/** Records the client CLIs; runs the real configurator, so the written configs are the real ones. */
class ClientRunner implements Runner {
  readonly calls: string[] = [];
  readonly exit = new Map<string, number>();
  private readonly real = new ProcessRunner();

  async run(name: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
    this.calls.push(`${name} ${args.join(' ')}`);
    if (args.some((arg) => arg.endsWith('configure_agent_integrations.py'))) return this.real.run(name, args, options);
    const code = this.exit.get(`${name} ${args.slice(0, 3).join(' ')}`) ?? 0;
    return { code, output: code ? `${name} failed` : '', stdout: '' };
  }
}

describe('Installer', () => {
  let root = '';
  let runner: ClientRunner;
  let log: MemoryLog;
  let refreshed = 0;
  const tools = new Map<string, string>();
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'asm-install-'));
    runner = new ClientRunner();
    log = new MemoryLog();
    refreshed = 0;
    tools.clear();
    tools.set('uv', join(root, 'bin', 'uv'));
    tools.set('codex', join(root, 'bin', 'codex'));
    tools.set('grok', join(root, 'bin', 'grok'));
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const options = (overrides: Partial<InstallOptions> = {}): InstallOptions => ({
    repo: REPO, runtime: join(root, 'runtime'), configHome: join(root, 'home'),
    skipRefresh: false, skipClientCli: false, env: process.env, ...overrides,
  });
  const installer = () => new Installer(runner, log, async () => { refreshed += 1; }, (name) => tools.get(name));
  const json = (rel: string) => JSON.parse(readFileSync(join(root, 'home', rel), 'utf8')) as Record<string, Record<string, Record<string, unknown>>>;

  it('refreshes, writes every client config with the absolute uv, and registers Codex and Grok', async () => {
    await installer().run(options());
    expect(refreshed).toBe(1);
    expect(json('.claude.json').mcpServers?.asm?.command).toBe(tools.get('uv'));
    expect(existsSync(join(root, 'home', '.claude', 'settings.json'))).toBe(true);
    const clients = runner.calls.filter((call) => !call.includes('configure_agent_integrations.py'));
    const server = `-- ${tools.get('uv')} run --directory ${join(root, 'runtime')} python mcp_server.py`;
    expect(clients).toEqual([`codex mcp add asm ${server}`, `grok mcp add --scope user asm ${server}`]);
  });

  it('fails with the client\'s exit code when a registration fails, and stops there', async () => {
    runner.exit.set('codex mcp add asm', 19);
    const failure = await installer().run(options()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InstallError);
    expect((failure as InstallError).exitCode).toBe(19);
    expect(runner.calls.some((call) => call.startsWith('grok'))).toBe(false);
  });

  it('refuses to start without uv, and says where to get it', async () => {
    tools.delete('uv');
    await expect(installer().run(options())).rejects.toThrow('uv is required. Install it from https://docs.astral.sh/uv/ and run this installer again.');
    expect(refreshed).toBe(0);
  });

  it('can skip the refresh and the client CLIs', async () => {
    await installer().run(options({ skipRefresh: true, skipClientCli: true }));
    expect(refreshed).toBe(0);
    expect(runner.calls.filter((call) => !call.includes('configure_agent_integrations.py'))).toEqual([]);
  });

  it('includes the legacy Kimi CLI config when ~/.kimi exists', async () => {
    mkdirSync(join(root, 'home', '.kimi'), { recursive: true });
    await installer().run(options({ skipRefresh: true, skipClientCli: true }));
    expect(runner.calls.find((call) => call.includes('configure_agent_integrations.py'))).toContain('--include-legacy-kimi');
    expect(json('.kimi/mcp.json').mcpServers?.asm?.command).toBe(tools.get('uv'));
  });

  describe('pythonRequestFor', () => {
    // process.arch and PROCESSOR_IDENTIFIER as measured in a Windows 11 ARM64 VM (23/12/2026).
    const ARM_CPU = { PROCESSOR_IDENTIFIER: 'ARMv8 (64-bit) Family 8 Model 0 Revision   0, QEMU' };
    it('asks for x64 Python on Windows on ARM, whichever Node build runs the installer', () => {
      expect(pythonRequestFor('win32', 'arm64', ARM_CPU)).toBe('cpython-3.12-windows-x86_64-none');
      expect(pythonRequestFor('win32', 'x64', ARM_CPU)).toBe('cpython-3.12-windows-x86_64-none'); // emulated Node says AMD64
    });
    it('leaves uv\'s pick alone everywhere else', () => {
      expect(pythonRequestFor('win32', 'x64', { PROCESSOR_IDENTIFIER: 'Intel64 Family 6 Model 154 Stepping 3, GenuineIntel' })).toBeUndefined();
      expect(pythonRequestFor('win32', 'x64', {})).toBeUndefined();
      expect(pythonRequestFor('darwin', 'arm64', {})).toBeUndefined();
      expect(pythonRequestFor('linux', 'arm64', {})).toBeUndefined();
    });
  });

  describe('Python pin', () => {
    const X64 = 'cpython-3.12-windows-x86_64-none';
    const quiet: Runner = { run: async () => ({ code: 0, output: '', stdout: '' }) };
    // A scratch checkout: these runs must never write into the real repository.
    const pinned = (dir: string) => join(dir, '.python-version');
    const run = async (pythonRequest?: string, seen: boolean[] = []) => {
      const repo = join(root, 'repo');
      mkdirSync(repo, { recursive: true });
      const refresh = async () => { seen.push(existsSync(pinned(repo)), existsSync(pinned(join(root, 'runtime')))); };
      await new Installer(quiet, log, refresh, (name) => tools.get(name)).run(options({ repo, skipClientCli: true, pythonRequest }));
      return repo;
    };

    it('pins the requested Python in the checkout and the runtime before the refresh runs uv', async () => {
      const seen: boolean[] = [];
      const repo = await run(X64, seen);
      expect(seen).toEqual([true, true]);
      expect(readFileSync(pinned(repo), 'utf8')).toBe(`${X64}\n`);
      expect(readFileSync(pinned(join(root, 'runtime')), 'utf8')).toBe(`${X64}\n`);
    });

    it('keeps a pin the user already set, and warns when it differs', async () => {
      mkdirSync(join(root, 'repo'), { recursive: true });
      writeFileSync(pinned(join(root, 'repo')), '3.13\n');
      const repo = await run(X64);
      expect(readFileSync(pinned(repo), 'utf8')).toBe('3.13\n');
      expect(log.lines.some((line) => line.startsWith('WARN ') && line.includes('3.13') && line.includes(X64))).toBe(true);
      await run(X64);
      expect(log.lines.filter((line) => line.startsWith('WARN ') && line.includes(pinned(join(root, 'runtime'))))).toEqual([]);
    });

    it('pins nothing when no Python is requested', async () => {
      const repo = await run(undefined);
      expect(existsSync(pinned(repo)) || existsSync(pinned(join(root, 'runtime')))).toBe(false);
    });
  });
});
