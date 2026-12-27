/** Commit pins and permissions for jobs that build and publish official artifacts. */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const DIR = path.join(ROOT, '.github', 'workflows');

const workflows = readdirSync(DIR)
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .map((name) => ({ name, body: readFileSync(path.join(DIR, name), 'utf8') }));

const SHA40 = /^[0-9a-f]{40}$/;

describe('workflows: сторонние actions', () => {
  it('в репозитории вообще есть workflow — иначе тест ничего не стережёт', () => {
    expect(workflows.length).toBeGreaterThan(0);
  });

  it('каждый прибит к commit SHA, а не к плавающему тегу', () => {
    const floating: string[] = [];
    for (const { name, body } of workflows) {
      for (const match of body.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)) {
        const ref = match[1];
        if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
        const at = ref.lastIndexOf('@');
        const version = at === -1 ? '' : ref.slice(at + 1);
        if (!SHA40.test(version)) floating.push(`${name}: ${ref}`);
      }
    }
    expect(floating, `не прибиты к SHA:\n  ${floating.join('\n  ')}`).toEqual([]);
  });

  it('рядом с SHA стоит комментарий с версией — иначе его никто не прочитает', () => {
    const unlabelled: string[] = [];
    for (const { name, body } of workflows) {
      for (const line of body.split('\n')) {
        if (!/^\s*(?:-\s*)?uses:\s*\S+@[0-9a-f]{40}/.test(line)) continue;
        if (!/#\s*v?\d/.test(line)) unlabelled.push(`${name}: ${line.trim()}`);
      }
    }
    expect(unlabelled, `SHA без версии в комментарии:\n  ${unlabelled.join('\n  ')}`).toEqual([]);
  });
});

describe('workflows: токен публикации', () => {
  function jobBody(body: string, job: string): string {
    const start = body.indexOf(`\n  ${job}:`);
    if (start === -1) return '';
    const rest = body.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}\w[\w-]*:\n/);
    const slice = next === -1 ? rest : rest.slice(0, next + 1);
    return slice
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
  }

  it.each(['release.yml', 'landing.yml'])('%s keeps publishing permissions out of build', (name) => {
    const wf = workflows.find((workflow) => workflow.name === name)!;
    const build = jobBody(wf.body, 'build');
    expect(build).not.toBe('');
    expect(build).not.toMatch(/contents: write|pages: write|id-token: write|FD_SIGNING_KEY/);
    expect(wf.body).not.toContain('DIST_PUSH_TOKEN');
  });

  it('release signs artifacts only in the publishing environment', () => {
    const wf = workflows.find((workflow) => workflow.name === 'release.yml')!;
    const publish = jobBody(wf.body, 'publish');
    expect(publish).toContain('environment: release-signing');
    expect(publish).toContain('FD_SIGNING_KEY:');
    expect(publish).toContain('contents: write');
    expect(publish).not.toMatch(/pnpm install|npm ci|npm run build/);
  });

  it('landing validates its artifact and deploys without running the build in publish', () => {
    const wf = workflows.find((workflow) => workflow.name === 'landing.yml')!;
    const build = jobBody(wf.body, 'build');
    const publish = jobBody(wf.body, 'publish');
    expect(build.indexOf('-type l -o -name .git')).toBeGreaterThan(-1);
    expect(build.indexOf('actions/upload-pages-artifact')).toBeGreaterThan(
      build.indexOf('-type l -o -name .git'),
    );
    expect(publish).toContain('actions/deploy-pages');
    expect(publish).not.toMatch(/pnpm install|npm ci|npm run build/);
  });
});
