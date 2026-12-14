import { npmEnvironment, packageProblems, runNpm, withPackageStage } from './package-contents.mts';

let files;
try {
  files = JSON.parse(
    withPackageStage(process.cwd(), (stage) =>
      runNpm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: stage, env: npmEnvironment() })
    )
  )[0].files.map(({ path }) => path);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
const problems = packageProblems(files);
if (problems.length) {
  console.error('Package allowlist failed:', problems);
  process.exit(1);
}
console.log(`Package allowlist passed (${files.length} files). No publication was performed.`);
