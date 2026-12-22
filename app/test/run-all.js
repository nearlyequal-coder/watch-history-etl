/* Runs all Node tests (including ZIP fixture generation) with zero dependencies.
 * Run from repository root: node app/test/run-all.js
 * Or from app/:             node test/run-all.js
 */
'use strict';
const path = require('path');
const { execFileSync } = require('child_process');

const scripts = [
  path.join(__dirname, 'test.js'),
  path.join(__dirname, 'make-fixture.js'),
  path.join(__dirname, 'test-zip.js'),
];

for (const script of scripts) {
  console.log('\n=== ' + path.relative(process.cwd(), script) + ' ===');
  execFileSync(process.execPath, [script], { stdio: 'inherit' });
}

console.log('\nAll test suites passed.');
