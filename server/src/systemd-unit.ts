/**
 * Adds `OOMPolicy=continue` to a systemd unit's [Service] section, unless the
 * unit already sets a policy. Under systemd's default, `stop`, the kernel
 * killing any process in the service for memory stops the whole service, so
 * one agent command that runs out of memory ends every session. Returns
 * `body` unchanged when there is nothing to add.
 */
export function withOomPolicyContinue(body: string): string {
  if (/^OOMPolicy=/m.test(body)) return body;
  return body.replace(/^\[Service\][ \t]*$/m, (header) => `${header}\nOOMPolicy=continue`);
}
