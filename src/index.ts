import { main } from './cli.ts';

main(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Lolly failed: ${message}\n`);
  process.exitCode = 1;
});
