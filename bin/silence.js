// node:sqlite prints an ExperimentalWarning on Node 22; it is noise for CLI users.
const emit = process.emitWarning;
process.emitWarning = function (warning, ...args) {
  const text = typeof warning === 'string' ? warning : warning?.message;
  if (text && text.includes('SQLite')) return;
  return emit.call(process, warning, ...args);
};
