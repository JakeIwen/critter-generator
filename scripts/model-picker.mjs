// CLI: node scripts/model-picker.mjs copy|check --target <absolute dir> [--target ...]
import { checkPicker, copyPicker } from './model-picker/distribution.mjs';

function parse(argv) {
  const [command, ...rest] = argv;
  const targets = [];
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== '--target' || !rest[i + 1]) throw new Error(`unexpected argument: ${rest[i]}`);
    targets.push(rest[i + 1]);
  }
  return { command, targets };
}

try {
  const { command, targets } = parse(process.argv.slice(2));
  if (command === 'copy') console.log(`copied to ${targets.length} target(s), digest ${await copyPicker(targets)}`);
  else if (command === 'check') {
    const problems = await checkPicker(targets);
    if (problems.length) { console.error(problems.join('\n')); process.exitCode = 1; }
    else console.log(`${targets.length} target(s) match the canonical picker`);
  } else throw new Error('usage: model-picker.mjs copy|check --target <absolute dir> [--target ...]');
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
