import { describe, it, expect } from 'vitest';
import { deployStreamUrl } from '../deploy-stream';

describe('deployStreamUrl (§3.9)', () => {
  it('называет деплой, когда страница открыта на конкретном', () => {
    expect(deployStreamUrl('p1', 'dep-atlas-23')).toBe(
      '/api/projects/p1/deploy/stream?deploymentId=dep-atlas-23',
    );
  });

  it('не называет ничего на псевдо-адресе current — там правило «самый новый» и есть смысл', () => {
    expect(deployStreamUrl('p1', 'current')).toBe('/api/projects/p1/deploy/stream');
    expect(deployStreamUrl('p1', undefined)).toBe('/api/projects/p1/deploy/stream');
  });

  it('экранирует id — он приходит из адресной строки', () => {
    expect(deployStreamUrl('p1', 'a b&c')).toBe(
      '/api/projects/p1/deploy/stream?deploymentId=a%20b%26c',
    );
  });
});
