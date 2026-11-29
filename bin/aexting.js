#!/usr/bin/env node
import './silence.js';
const { main } = await import('../dist/cli/index.js');
main();
