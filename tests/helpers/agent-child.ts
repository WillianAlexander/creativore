import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const markerIndex = args.indexOf('--reel-execution');
const executionId = markerIndex >= 0 ? args[markerIndex + 1] : undefined;
if (!executionId) throw new Error('missing --reel-execution <id>');

let grandchild: ReturnType<typeof spawn> | undefined;
if (args.includes('--spawn-grandchild')) {
  grandchild = spawn(process.execPath, [import.meta.filename, '--reel-execution', executionId], {
    stdio: 'ignore',
    windowsHide: true,
  });
}

if (grandchild?.pid !== undefined) console.log(`ready ${process.pid} grandchild ${grandchild.pid}`);
else console.log(`ready ${process.pid}`);

setInterval(() => {}, 1000);
