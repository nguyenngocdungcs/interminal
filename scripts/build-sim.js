// Simulates long-running tasks whose output redraws in place.
// Usage:
//   node scripts/build-sim.js docker [seconds] [--fail]  -> BuildKit-style multi-line progress (cursor up + redraw)
//   node scripts/build-sim.js npm [seconds] [--fail]     -> npm install-style progress line with warnings above it
// Default: docker, 8 seconds. --fail ends with an error and exit code 1.

const args = process.argv.slice(2);
const mode = args.find((a) => a === 'docker' || a === 'npm') ?? 'docker';
const durationArg = args.find((a) => !isNaN(parseFloat(a)));
const durationMs = (durationArg ? parseFloat(durationArg) : 8) * 1000;
const shouldFail = args.includes('--fail');
const start = Date.now();
const elapsed = () => (Date.now() - start) / 1000;
const out = (s) => process.stdout.write(s);

if (mode === 'docker') {
  const steps = [
    '[internal] load build definition from Dockerfile',
    '[internal] load metadata for docker.io/library/node:20-alpine',
    '[1/5] FROM docker.io/library/node:20-alpine',
    '[2/5] WORKDIR /app',
    '[3/5] COPY package*.json ./',
    '[4/5] RUN npm ci --omit=dev',
    '[5/5] COPY . .',
    'exporting to image',
  ];
  const failAt = 5; // [4/5] RUN npm ci
  const stepMs = durationMs / steps.length;
  const times = steps.map(() => 0);
  let current = 0;
  let drawn = 0;

  const render = (final = false) => {
    if (drawn > 0) {
      out(`\x1b[${drawn}A\r`); // Back to the header line.
    }
    const done = final ? current + (shouldFail ? 0 : 1) : current;
    const lines = [`[+] Building ${elapsed().toFixed(1)}s (${done}/${steps.length})${final && !shouldFail ? ' FINISHED' : ''}`];
    for (let i = 0; i <= Math.min(current, steps.length - 1); i++) {
      const prefix = final && shouldFail && i === current ? ' => ERROR ' : ' => ';
      lines.push(`${prefix}${steps[i]}`.padEnd(66) + `${times[i].toFixed(1)}s`);
    }
    for (const line of lines) {
      out(`\x1b[2K${line}\n`);
    }
    drawn = lines.length;
  };

  const timer = setInterval(() => {
    const stepStart = start + current * stepMs;
    times[current] = (Date.now() - stepStart) / 1000;
    if (Date.now() - stepStart >= stepMs) {
      if (shouldFail && current === failAt) {
        clearInterval(timer);
        render(true);
        out(`------\n > ${steps[current]}:\n`);
        out('npm ERR! code ECONNRESET\nnpm ERR! network aborted\n------\n');
        out(`ERROR: failed to solve: process "/bin/sh -c npm ci --omit=dev" did not complete successfully: exit code: 1\n`);
        process.exit(1);
      }
      if (current === steps.length - 1) {
        clearInterval(timer);
        render(true);
        out(' => => naming to docker.io/library/app:latest\n');
        process.exit(0);
      }
      current += 1;
    }
    render();
  }, 100);
} else {
  const warnings = [
    'npm WARN deprecated inflight@1.0.6: This module is not supported, and leaks memory.',
    'npm WARN deprecated glob@7.2.3: Glob versions prior to v9 are no longer supported',
    'npm WARN deprecated rimraf@3.0.2: Rimraf versions prior to v4 are no longer supported',
  ];
  const packages = ['lodash', 'react', 'typescript', 'esbuild', 'vite', 'zod', 'fastify', 'node-pty', 'xterm'];
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const width = 18;
  let tick = 0;
  let warned = 0;

  const timer = setInterval(() => {
    const ratio = Math.min(1, (Date.now() - start) / durationMs);
    // Warnings appear above the progress line: clear the line, print the warning, draw the line again.
    if (warned < warnings.length && ratio >= (warned + 1) / (warnings.length + 2)) {
      out(`\r\x1b[K${warnings[warned]}\n`);
      warned += 1;
    }
    if (ratio >= 1) {
      clearInterval(timer);
      out('\r\x1b[K');
      if (shouldFail) {
        out('npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE unable to resolve dependency tree\n');
        out('npm ERR! A complete log of this run can be found in: /tmp/npm-cache/_logs/debug.log\n');
        process.exit(1);
      }
      out(`\nadded 512 packages, and audited 513 packages in ${elapsed().toFixed(0)}s\n\n`);
      out('87 packages are looking for funding\n  run `npm fund` for details\n\nfound 0 vulnerabilities\n');
      process.exit(0);
    }
    const filled = Math.round(width * ratio);
    const bar = '#'.repeat(filled) + '.'.repeat(width - filled);
    const pkg = packages[Math.floor(tick / 5) % packages.length];
    const line = `(${bar}) ${frames[tick % frames.length]} reify:${pkg}: timing reifyNode:node_modules/${pkg} Completed in ${tick * 7}ms`;
    // Like npm, cut the line to the terminal width: a wrapped line cannot be redrawn with \r.
    out(`\r\x1b[K${line.slice(0, (process.stdout.columns || 80) - 1)}`);
    tick += 1;
  }, 80);
}
