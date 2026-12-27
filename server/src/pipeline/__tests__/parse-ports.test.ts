import { describe, it, expect } from 'vitest';
import { parseListeningPorts } from '../deploy-pipeline.js';

// AUDIT T4.6 — parse the local-address column, not a loose whole-line regex.
describe('parseListeningPorts', () => {
  it('parses ss -tlnH output (IPv4 + IPv6)', () => {
    const ss = [
      'LISTEN 0      128          127.0.0.1:8080       0.0.0.0:*',
      'LISTEN 0      511            0.0.0.0:80          0.0.0.0:*',
      'LISTEN 0      128               [::]:443            [::]:*',
    ].join('\n');
    const ports = parseListeningPorts(ss);
    expect([...ports].sort((a, b) => a - b)).toEqual([80, 443, 8080]);
  });

  it('does not pick up digits from address octets or the peer column', () => {
    // 127.0.0.1 and the peer "0.0.0.0:*" must not contribute ports.
    const ports = parseListeningPorts('LISTEN 0 128 127.0.0.1:3000 0.0.0.0:*');
    expect([...ports]).toEqual([3000]);
  });

  it('parses BSD-style netstat (addr.PORT)', () => {
    const ports = parseListeningPorts('tcp4  0  0  127.0.0.1.5432  *.*  LISTEN');
    expect([...ports]).toEqual([5432]);
  });

  it('returns an empty set for empty or unusable output', () => {
    expect(parseListeningPorts('').size).toBe(0);
    expect(parseListeningPorts('garbage line').size).toBe(0);
  });
});
